// QA pass on 170 (piece 22a): the helpers behind the guest, Home and People fixes. Home's own screens are in home.test.tsx.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canWriteMemoryScope, isGuestRole } from '@deft/shared';
import { defaultWikiScope } from '@/lib/wiki-write-scope';
import { selectionInList } from '@/lib/people-selection';
import { openDeftyDm } from '@/lib/quick-actions';
import { ROOM_APPROVALS_READ_OPTIONS, isRateLimitedRead, roomApprovalsReadError, roomApprovalsRetryDelayMs } from '@/lib/room-approvals-read';

// ───── Q14: Knowledge shows write actions by the rule the API enforces (W2-AI-001, @deft/shared) ─────

test('Q14: a guest may not write company (org) memory; their own and space pages they may', () => {
  assert.equal(canWriteMemoryScope('guest', 'org'), false);
  assert.equal(canWriteMemoryScope('guest', 'space'), true);
  assert.equal(canWriteMemoryScope('guest', 'user'), true);
  for (const role of ['owner', 'admin', 'member']) {
    for (const scope of ['org', 'space', 'user']) assert.equal(canWriteMemoryScope(role, scope), true, `${role} ${scope}`);
  }
  assert.equal(isGuestRole('guest'), true);
  assert.equal(isGuestRole('member'), false);
});

test('Q14: New starts in a scope the person may write: company for a member, their own for a guest', () => {
  assert.equal(defaultWikiScope('member'), 'org');
  assert.equal(defaultWikiScope('owner'), 'org');
  assert.equal(defaultWikiScope('guest'), 'user');
});

// ───── Q11: Settings · People never keeps someone in the pane whom the list hides ─────

test('Q11: a selection the filter still shows is kept', () => {
  assert.equal(selectionInList('aria', ['kai', 'aria']), 'aria');
});

test('Q11: a filter that hides the selected person moves the pane to the first match, or clears it', () => {
  assert.equal(selectionInList('aria', ['scout', 'forge']), 'scout');
  assert.equal(selectionInList('aria', []), null);
  assert.equal(selectionInList(null, []), null);
});

// ───── Q15: Ask Defty for a guest ─────

const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const DEFTY = { id: 'u-defty', name: 'Defty', email: 'deft-agent@system.local', kind: 'agent' };

test('Q15: a guest\'s Ask Defty finds Defty by the workspace\'s Defty id: the member list hides every email but their own', async () => {
  // What GET /api/members answers a guest who shares a DM with Defty: Defty is listed, its email is not.
  const guestView = [{ ...DEFTY, email: null }, { id: 'u-guest', name: 'Gus Guest', email: 'gus@example.test', kind: 'human' }];
  const members = (list: unknown[]) => ({ get: async (path: string) => (path === '/api/members' ? json(list) : json({}, 404)) }) as never;
  const seen: string[] = [];
  const open = async (id: string) => { seen.push(id); return true; };
  assert.equal(await openDeftyDm(members(guestView), open), false, 'by email alone, a guest never finds Defty (the QA failure)');
  assert.equal(await openDeftyDm(members(guestView), open, 'u-defty'), true);
  assert.deepEqual(seen, ['u-defty'], 'the same DM the chat list opens');
  // A member, who sees emails, still finds Defty with or without the id.
  assert.equal(await openDeftyDm(members([DEFTY]), open, null), true);
});

// ───── Q06: a room's approval lists, read less often and recovering from a 429 on their own ─────

test('Q06: a 429 is always read again, never before its Retry-After; other failures as SWR does, then not', () => {
  const limited = roomApprovalsReadError({ status: 429, headers: new Headers({ 'Retry-After': '12' }) }, 'receipts');
  assert.equal(isRateLimitedRead(limited), true);
  for (const count of [1, 2, 6, 20]) {
    const wait = roomApprovalsRetryDelayMs(limited, count, () => 0)!;
    assert.ok(wait >= 12_000 && wait <= 61_000, `retry ${count}: ${wait} ms`);
  }
  // No Retry-After: still read again, after a pause.
  const bare = roomApprovalsReadError({ status: 429, headers: new Headers() }, 'pending actions');
  assert.ok(roomApprovalsRetryDelayMs(bare, 1, () => 0)! >= 5_000);
  const broken = roomApprovalsReadError({ status: 500, headers: new Headers() }, 'receipts');
  assert.equal(isRateLimitedRead(broken), false);
  assert.ok(roomApprovalsRetryDelayMs(broken, 1, () => 0.5)! > 0);
  assert.equal(roomApprovalsRetryDelayMs(broken, 6), null);
});

test('Q06: both lists, in the channel and in its thread panel, are read with the deduping and the 429 retry', () => {
  assert.ok(ROOM_APPROVALS_READ_OPTIONS.dedupingInterval >= 15_000 && ROOM_APPROVALS_READ_OPTIONS.dedupingInterval < 30_000,
    'longer than a quick round of DMs, shorter than the 30-second poll');
  for (const file of ['components/space-chat.tsx', 'components/thread-panel.tsx', 'hooks/use-room-receipts.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /refreshInterval: ROOM_PENDING_APPROVALS_REFRESH_MS,[^\n]*\.\.\.ROOM_APPROVALS_READ_OPTIONS/, `${file}: read with the options`);
    assert.match(source, /throw roomApprovalsReadError\(/, `${file}: a refusal keeps its status and Retry-After`);
  }
  const receipts = readFileSync(new URL('../hooks/use-room-receipts.ts', import.meta.url), 'utf8');
  assert.match(receipts, /shouldRetryOnError: isRateLimitedRead/, 'receipts: a 429 is read again, no longer left failed');
});
