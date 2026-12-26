/**
 * Run: pnpm exec tsx --test apps/web/src/lib/bulk-invite.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BulkInviteRowResult } from './bulk-invite';
import * as bulkInvite from './bulk-invite';

const {
  BULK_INVITE_MAX_ADDRESSES,
  isValidInviteEmail,
  openInviteTo,
  parseBulkInviteInput,
  evaluateBulkInviteSeats,
  didPreflightChange,
  classifyInviteError,
  runBulkInvite,
  reconcileUncertainInvites,
  buildInviteMailtoHref,
} = bulkInvite;

test('parseBulkInviteInput splits on comma, semicolon, space and newline, trims, preserves first-seen spelling, dedupes case-insensitively and validates', () => {
  const raw = [
    '  Alice@Northstar.Example , BOB@northstar.example; Carol.Sato+ops@sub.northstar.example',
    'alice@northstar.example   not-an-email',
    '  ; , @missing.local, bad..dot@example.com',
    'bob@northstar.example\tdave@northstar.example',
  ].join('\r\n');

  const plan = parseBulkInviteInput(raw, ['bob@northstar.example']);

  assert.deepEqual(plan.valid, [
    'Alice@Northstar.Example',
    'BOB@northstar.example',
    'Carol.Sato+ops@sub.northstar.example',
    'dave@northstar.example',
  ]);
  assert.deepEqual(plan.invalid, [
    'not-an-email',
    '@missing.local',
    'bad..dot@example.com',
  ]);
  assert.equal(plan.duplicateCount, 2);
  assert.equal(plan.totalUnique, 7);
  assert.equal(plan.alreadyMemberCount, 1);
  assert.equal(plan.newValidCount, 3);
  assert.equal(plan.overMaxAddresses, false);
  assert.equal(
    plan.rows.find((row) => row.email === 'BOB@northstar.example')?.alreadyMember,
    true,
  );
  assert.equal(
    plan.rows.find((row) => row.email === 'Alice@Northstar.Example')?.alreadyMember,
    false,
  );
});

test('runBulkInvite skips existing active members across case differences and preserves first-seen email spelling for new invites', async () => {
  const plan = parseBulkInviteInput(
    'alice@northstar.example; Bob@Northstar.Example; ALICE@northstar.example',
    ['Alice@Northstar.Example'],
  );
  assert.equal(plan.duplicateCount, 1);
  assert.equal(plan.alreadyMemberCount, 1);
  assert.equal(plan.newValidCount, 1);

  const sent: string[] = [];
  const results = await runBulkInvite(plan, 'member', async (email) => {
    sent.push(email);
    return {
      ok: true,
      status: 201,
      body: { invite_url: `https://deft.example/invite#token=tok_${email}`, expires_at: '2026-12-16T10:00:00.000Z' },
    };
  });

  assert.deepEqual(sent, ['Bob@Northstar.Example']);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.email, 'alice@northstar.example');
  assert.equal(results[0]?.status, 'already_member');
  assert.equal(results[0]?.code, 'ALREADY_MEMBER');
  assert.equal(results[1]?.email, 'Bob@Northstar.Example');
  assert.equal(results[1]?.status, 'invited');
});

test('parseBulkInviteInput enforces the 50-address limit after deduplication', () => {
  assert.equal(BULK_INVITE_MAX_ADDRESSES, 50);

  const exactlyFiftyWithDupes = [
    ...Array.from({ length: 50 }, (_, i) => `person${i + 1}@northstar.example`),
    'PERSON1@northstar.example',
    'person2@northstar.example',
  ].join('\n');
  const plan50 = parseBulkInviteInput(exactlyFiftyWithDupes);
  assert.equal(plan50.totalUnique, 50);
  assert.equal(plan50.duplicateCount, 2);
  assert.equal(plan50.overMaxAddresses, false);

  const fiftyOne = Array.from({ length: 51 }, (_, i) => `person${i + 1}@northstar.example`).join(', ');
  const plan51 = parseBulkInviteInput(fiftyOne);
  assert.equal(plan51.totalUnique, 51);
  assert.equal(plan51.overMaxAddresses, true);
});

test('evaluateBulkInviteSeats blocks over-limit batches before anything is sent and accounts for existing members', () => {
  // 5 addresses: 1 current member, 1 invalid, 3 new valid; only 2 seats left (2 of 4 used).
  const plan = parseBulkInviteInput(
    'ben@northstar.example, bad-email, maya@northstar.example, omar@northstar.example, priya@northstar.example',
    ['ben@northstar.example'],
  );
  const hostedTwoLeft = {
    hosted: true,
    seats_in_use: 2,
    seat_limit: 4,
    growth_frozen: false,
    frozen_reason: null,
    buy_seats_url: 'https://billing.deft.example/seats',
  };

  const overCheck = evaluateBulkInviteSeats(plan, 'member', hostedTwoLeft);
  assert.equal(overCheck.allowed, false);
  assert.equal(overCheck.blockedReason, 'over_seat_limit');
  assert.equal(overCheck.seatsNeeded, 3);
  assert.equal(overCheck.seatsLeft, 2);
  assert.equal(overCheck.overBy, 1);

  // Removing 1 new person leaves 2 new valid + 1 existing member -> uses 2 seats, fits in 2 left.
  const planFits = parseBulkInviteInput(
    'ben@northstar.example, bad-email, maya@northstar.example, omar@northstar.example',
    ['ben@northstar.example'],
  );
  const fitCheck = evaluateBulkInviteSeats(planFits, 'member', hostedTwoLeft);
  assert.equal(fitCheck.allowed, true);
  assert.equal(fitCheck.blockedReason, null);
  assert.equal(fitCheck.seatsNeeded, 2);
  assert.equal(fitCheck.seatsLeft, 2);
  assert.equal(fitCheck.seatsLeftAfter, 0);
  assert.equal(fitCheck.overBy, 0);

  // Guests never use paid seats even when paid seats are full.
  const guestCheck = evaluateBulkInviteSeats(plan, 'guest', {
    ...hostedTwoLeft,
    seats_in_use: 4,
    seat_limit: 4,
  });
  assert.equal(guestCheck.allowed, true);
  assert.equal(guestCheck.seatsNeeded, 0);

  // Frozen hosted cell refuses non-guest invites.
  const frozenCheck = evaluateBulkInviteSeats(planFits, 'member', {
    ...hostedTwoLeft,
    growth_frozen: true,
    frozen_reason: 'expired',
  });
  assert.equal(frozenCheck.allowed, false);
  assert.equal(frozenCheck.blockedReason, 'growth_frozen');

  // Self-hosted cell has no paid seat cap.
  const selfHostedCheck = evaluateBulkInviteSeats(plan, 'member', {
    hosted: false,
    seats_in_use: 12,
    seat_limit: null,
    growth_frozen: false,
    frozen_reason: null,
  });
  assert.equal(selfHostedCheck.allowed, true);
  assert.equal(selfHostedCheck.seatsLeft, null);

  // Unavailable seat status fails closed before sending.
  const missingCheck = evaluateBulkInviteSeats(planFits, 'member', null);
  assert.equal(missingCheck.allowed, false);
  assert.equal(missingCheck.blockedReason, 'seat_status_unavailable');
});

test('isValidInviteEmail matches Zod z.string().email() parity', () => {
  for (const rejected of [
    'a!b@example.com',
    'a%b@example.com',
    'a/b@example.com',
    'a=b@example.com',
    'a?b@example.com',
    'a^b@example.com',
    'a`b@example.com',
    'a{b@example.com',
    '.leading@example.com',
    'trailing.@example.com',
    'bad..dot@example.com',
    'missing@tld',
  ]) {
    assert.equal(isValidInviteEmail(rejected), false, `expected invalid: ${rejected}`);
  }

  for (const accepted of [
    'Alice.Sato+ops@sub.northstar.example',
    "o'neil_1-2@northstar.example",
    `${'a'.repeat(65)}@example.com`,
    `${'a'.repeat(240)}@sub.example.com`,
  ]) {
    assert.equal(isValidInviteEmail(accepted), true, `expected valid: ${accepted}`);
  }
});

test('didPreflightChange detects seat and membership changes between confirm and send', () => {
  const seatsTwoLeft = {
    hosted: true,
    seats_in_use: 2,
    seat_limit: 4,
    growth_frozen: false,
    frozen_reason: null,
  };
  const planA = parseBulkInviteInput('b@example.com, c@example.com', ['b@example.com']);
  const evalA = evaluateBulkInviteSeats(planA, 'member', seatsTwoLeft);

  // Another admin deactivates B -> B is no longer an active member, so batch now needs 2 seats instead of 1.
  const planB = parseBulkInviteInput('b@example.com, c@example.com', []);
  const evalB = evaluateBulkInviteSeats(planB, 'member', seatsTwoLeft);
  assert.equal(didPreflightChange(planA, evalA, planB, evalB), true);

  // Another admin uses 1 seat -> seatsLeft drops from 2 to 1.
  const evalFewerSeats = evaluateBulkInviteSeats(planA, 'member', { ...seatsTwoLeft, seats_in_use: 3 });
  assert.equal(didPreflightChange(planA, evalA, planA, evalFewerSeats), true);

  // Recipient swap with identical counts must still be detected.
  const planRecipientSwap = parseBulkInviteInput('b@example.com, d@example.com', ['b@example.com']);
  const evalRecipientSwap = evaluateBulkInviteSeats(planRecipientSwap, 'member', seatsTwoLeft);
  assert.equal(didPreflightChange(planA, evalA, planRecipientSwap, evalRecipientSwap), true);

  // Membership swap preserving aggregate counts (b deactivated, c activated) must be detected.
  const planMemberSwap = parseBulkInviteInput('b@example.com, c@example.com', ['c@example.com']);
  const evalMemberSwap = evaluateBulkInviteSeats(planMemberSwap, 'member', seatsTwoLeft);
  assert.equal(didPreflightChange(planA, evalA, planMemberSwap, evalMemberSwap), true);

  // Unchanged snapshot -> false.
  assert.equal(didPreflightChange(planA, evalA, planA, evalA), false);
});

test('a refused invite gives neutral guidance for a well-formed address', async () => {
  const plan = parseBulkInviteInput('assistant@example.test, not-an-email');
  const [refused, malformed] = await runBulkInvite(plan, 'member', async (email) => {
    assert.equal(email, 'assistant@example.test');
    return { ok: false, status: 400, body: { error: 'Invalid input', code: 'VALIDATION_ERROR' } };
  });
  assert.equal(refused?.status, 'validation_error');
  assert.equal(refused?.message, 'Try a different email address to invite this person.');
  assert.equal(refused?.inviteUrl, null);
  assert.equal(malformed?.status, 'invalid');
  assert.equal(malformed?.message, 'Invalid email address (not sent)');
});

test('runBulkInvite sends valid rows sequentially, skips invalid rows, and continues across non-seat error codes', async () => {
  const plan = parseBulkInviteInput(
    [
      'existing@northstar.example',
      'not-an-email',
      'maya@northstar.example',
      'bad-server@northstar.example',
      'protected@northstar.example',
      'dropped@northstar.example',
    ].join('\n'),
  );

  let inFlight = 0;
  let maxConcurrent = 0;
  const called: string[] = [];

  const responses: Record<string, () => Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>> = {
    'existing@northstar.example': async () => ({
      ok: false,
      status: 409,
      body: { error: 'User is already a member', code: 'ALREADY_MEMBER' },
    }),
    'maya@northstar.example': async () => ({
      ok: true,
      status: 201,
      body: {
        success: true,
        user_id: 'user-maya',
        invite_url: 'https://deft.example/invite#token=tok_maya',
        expires_at: '2026-12-16T10:00:00.000Z',
      },
    }),
    'bad-server@northstar.example': async () => ({
      ok: false,
      status: 400,
      body: { error: 'Invalid input', code: 'VALIDATION_ERROR' },
    }),
    'protected@northstar.example': async () => ({
      ok: false,
      status: 403,
      body: { error: 'Only the workspace owner can manage admins', code: 'FORBIDDEN' },
    }),
    'dropped@northstar.example': async () => {
      throw new Error('Network connection reset');
    },
  };

  const progressCounts: number[] = [];
  const results = await runBulkInvite(
    plan,
    'member',
    async (email) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      called.push(email);
      await new Promise((r) => setTimeout(r, 1));
      try {
        return await responses[email]!();
      } finally {
        inFlight -= 1;
      }
    },
    (snapshot) => {
      progressCounts.push(snapshot.length);
    },
  );

  assert.equal(maxConcurrent, 1, 'requests must run strictly sequentially');
  assert.equal(called.includes('not-an-email'), false, 'invalid emails must never be sent');
  assert.deepEqual(called, [
    'existing@northstar.example',
    'maya@northstar.example',
    'bad-server@northstar.example',
    'protected@northstar.example',
    'dropped@northstar.example',
  ]);
  assert.ok(progressCounts.length >= 5);

  const byEmail = new Map(results.map((r) => [r.email, r]));
  assert.equal(byEmail.get('existing@northstar.example')?.status, 'already_member');
  assert.equal(byEmail.get('not-an-email')?.status, 'invalid');
  assert.equal(byEmail.get('maya@northstar.example')?.status, 'invited');
  assert.equal(byEmail.get('maya@northstar.example')?.inviteUrl, 'https://deft.example/invite#token=tok_maya');
  assert.equal(byEmail.get('bad-server@northstar.example')?.status, 'validation_error');
  assert.equal(byEmail.get('protected@northstar.example')?.status, 'forbidden');
  assert.equal(byEmail.get('dropped@northstar.example')?.status, 'uncertain');
});

test('runBulkInvite stops sending further valid rows once the server refuses for seats', async () => {
  const plan = parseBulkInviteInput(
    'maya@northstar.example, omar@northstar.example, priya@northstar.example, not-an-email',
  );
  const called: string[] = [];

  const results = await runBulkInvite(plan, 'member', async (email) => {
    called.push(email);
    if (email === 'maya@northstar.example') {
      return {
        ok: true,
        status: 201,
        body: {
          success: true,
          invite_url: 'https://deft.example/invite#token=tok_maya',
          expires_at: '2026-12-16T10:00:00.000Z',
        },
      };
    }
    return {
      ok: false,
      status: 409,
      body: {
        error: 'This workspace is using all 4 paid seats.',
        code: 'SEAT_LIMIT_REACHED',
        buy_seats_url: 'https://billing.deft.example/seats',
      },
    };
  });

  assert.deepEqual(called, ['maya@northstar.example', 'omar@northstar.example'], 'nothing after seat refusal is sent');
  const byEmail = new Map(results.map((r) => [r.email, r]));
  assert.equal(byEmail.get('maya@northstar.example')?.status, 'invited');
  assert.equal(byEmail.get('omar@northstar.example')?.status, 'seat_limit');
  assert.equal(byEmail.get('omar@northstar.example')?.buySeatsUrl, 'https://billing.deft.example/seats');
  assert.equal(byEmail.get('priya@northstar.example')?.status, 'seat_limit');
  assert.match(byEmail.get('priya@northstar.example')?.message ?? '', /Not sent/);
  assert.equal(byEmail.get('not-an-email')?.status, 'invalid');
});

test('reconcileUncertainInvites recovers created invites from Pending invites so no link is ever lost', () => {
  const reconciled = reconcileUncertainInvites(
    [
      {
        email: 'maya@northstar.example',
        status: 'invited',
        code: null,
        message: 'Invitation created',
        inviteUrl: 'https://deft.example/invite#token=tok_maya',
        expiresAt: '2026-12-16T10:00:00.000Z',
        pendingInviteId: null,
        buySeatsUrl: null,
      },
      {
        email: 'dropped@northstar.example',
        status: 'uncertain',
        code: 'NETWORK_ERROR',
        message: 'Could not confirm whether this invite was created.',
        inviteUrl: null,
        expiresAt: null,
        pendingInviteId: null,
        buySeatsUrl: null,
      },
      {
        email: 'never-saved@northstar.example',
        status: 'uncertain',
        code: 'INTERNAL_ERROR',
        message: 'Server error',
        inviteUrl: null,
        expiresAt: null,
        pendingInviteId: null,
        buySeatsUrl: null,
      },
    ],
    [
      { id: 'inv-maya', email: 'maya@northstar.example', expires_at: '2026-12-16T10:00:00.000Z', status: 'pending' },
      { id: 'inv-dropped', email: 'DROPPED@northstar.example', expires_at: '2026-12-16T10:05:00.000Z', status: 'pending' },
    ],
  );

  assert.equal(reconciled[0]?.pendingInviteId, 'inv-maya');
  assert.equal(reconciled[0]?.status, 'invited');

  assert.equal(reconciled[1]?.status, 'created_link_recoverable');
  assert.equal(reconciled[1]?.pendingInviteId, 'inv-dropped');
  assert.equal(reconciled[1]?.expiresAt, '2026-12-16T10:05:00.000Z');

  assert.equal(reconciled[2]?.status, 'uncertain');
  assert.equal(reconciled[2]?.pendingInviteId, null);
});

test('classifyInviteError strips unsafe buy_seats_url values and maps known API codes', () => {
  const unsafe = classifyInviteError(409, {
    code: 'SEAT_LIMIT_REACHED',
    error: 'Out of seats',
    buy_seats_url: 'javascript:alert(1)',
  });
  assert.equal(unsafe.status, 'seat_limit');
  assert.equal(unsafe.buySeatsUrl, null);

  const frozen = classifyInviteError(409, {
    code: 'SEAT_GROWTH_FROZEN',
    error: 'Paused',
  });
  assert.equal(frozen.status, 'seat_frozen');
});

test('buildInviteMailtoHref URL-encodes subject and secret-fragment invite link, and rejects unsafe schemes', () => {
  const href = buildInviteMailtoHref(
    'maya+ops@northstar.example',
    'https://app.deft.example/invite#token=eyJ.abc_123&x=1',
  );
  assert.ok(href);
  assert.ok(href.startsWith('mailto:maya%2Bops%40northstar.example?subject='));
  assert.ok(href.includes('%23token%3DeyJ.abc_123%26x%3D1'), 'fragment # must be percent-encoded');
  assert.equal(href.includes('#token='), false, 'raw # must not appear in mailto query');

  assert.equal(buildInviteMailtoHref('maya@northstar.example', 'javascript:alert(1)'), null);
  assert.equal(buildInviteMailtoHref('maya@northstar.example', ''), null);
});

test('no bulk copy-all-links helper is exported', () => {
  for (const key of Object.keys(bulkInvite)) {
    assert.doesNotMatch(key.toLowerCase(), /copyall|alllinks/);
  }
});

test('each row says whether its invitation was emailed, and says nothing where nobody emails', async () => {
  const plan = parseBulkInviteInput('a@northstar.example, b@northstar.example, c@northstar.example');
  const answers: Array<Record<string, unknown>> = [{ email: 'queued' }, { email: 'not_sent' }, {}];
  const results = await runBulkInvite(plan, 'member', async (email) => {
    return { ok: true, status: 201, body: { invite_url: `https://deft.example/invite#token=${email}`, ...answers.shift() } };
  });
  assert.deepEqual(results.map((row) => [row.status, row.emailed]), [['invited', true], ['invited', false], ['invited', undefined]]);
  assert.equal('emailed' in results[2]!, false, 'a self-hosted row is what it always was');
});

test('an address that is invited already is not called a member, and can get a new link', async () => {
  const plan = parseBulkInviteInput('waiting@northstar.example, asked@northstar.example, here@northstar.example', ['waiting@northstar.example', 'here@northstar.example']);
  const sent = await runBulkInvite(plan, 'member', async () => ({
    ok: false, status: 409, body: { error: 'Already invited as a member, and not here yet.', code: 'ALREADY_INVITED', invite_id: 'invite-asked' },
  }));
  const rows = reconcileUncertainInvites(sent, [{ id: 'invite-waiting', email: 'Waiting@northstar.example', expires_at: null, status: 'pending' }]);
  assert.deepEqual(rows.map((row) => [row.email, row.status, row.pendingInviteId]), [
    ['waiting@northstar.example', 'already_invited', 'invite-waiting'],
    ['asked@northstar.example', 'already_invited', 'invite-asked'],
    ['here@northstar.example', 'already_member', null],
  ]);
});

test('the invitation of somebody who is in at once is known by its id, for what became of its email', () => {
  const sent: BulkInviteRowResult[] = [{
    email: 'Back@northstar.example', status: 'invited', code: null, message: 'Invitation created', inviteUrl: 'https://deft.example/invite#token=back',
    expiresAt: null, pendingInviteId: null, buySeatsUrl: null, emailed: true,
  }];
  const invites = [
    { id: 'now', email: 'back@northstar.example', expires_at: '2027-01-02T00:00:00.000Z', status: 'accepted' as const },
    { id: 'before', email: 'back@northstar.example', expires_at: null, status: 'expired' as const },
  ];
  assert.deepEqual(reconcileUncertainInvites(sent, invites), [{ ...sent[0], pendingInviteId: 'now', expiresAt: '2027-01-02T00:00:00.000Z' }]);
  assert.deepEqual(reconcileUncertainInvites(sent, []), sent);
});

test('an invitation that ran out counts as invited, and one only the owner can send again offers nothing to others', () => {
  const invites = [
    { id: 'in', email: 'here@northstar.example', expires_at: null, status: 'accepted' as const },
    { id: 'old', email: 'Late@northstar.example', expires_at: '2020-01-01T00:00:00Z', status: 'expired' as const },
    { id: 'boss', email: 'ada@northstar.example', expires_at: null, status: 'pending' as const, role: 'admin', owner_only: true },
    { id: 'plain', email: 'kim@northstar.example', expires_at: null, status: 'pending' as const, role: 'admin' },
  ];
  assert.equal(openInviteTo('late@northstar.example', invites)?.id, 'old');
  assert.equal(openInviteTo('here@northstar.example', invites), undefined);
  const row = (email: string, status: BulkInviteRowResult['status']): BulkInviteRowResult => ({
    email, status, code: null, message: '', inviteUrl: null, expiresAt: null, pendingInviteId: null, buySeatsUrl: null,
  });
  const sent = [row('late@northstar.example', 'already_member'), row('here@northstar.example', 'already_member'), row('ada@northstar.example', 'already_member'),
    row('kim@northstar.example', 'uncertain'), row('late@northstar.example', 'uncertain')];
  const said = (viewerIsOwner: boolean) => reconcileUncertainInvites(sent, invites, viewerIsOwner).map((each) => [each.status, each.pendingInviteId]);
  assert.deepEqual(said(true), [['already_invited', 'old'], ['already_member', null], ['already_invited', 'boss'], ['created_link_recoverable', 'plain'], ['uncertain', null]]);
  assert.deepEqual(said(false), [['already_invited', 'old'], ['already_member', null], ['already_invited', null], ['created_link_recoverable', null], ['uncertain', null]]);
});
