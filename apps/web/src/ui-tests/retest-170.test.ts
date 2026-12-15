// The 170 retest fixes (piece 25): a Home preview never ends in a cut tag, a quick round of DMs never shows
// "Could not load approvals.", a human is never called an agent, "1 link", "Knowledge pages", and spinners stand
// still under reduced motion. Pure: no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dropCutMarkup, unreadPreview } from '@/lib/attention-preview';
import {
  RoomApprovalsReadAborted, isAbortedRead, isRateLimitedRead, readRoomApprovals, resetRoomApprovalsReads,
  roomApprovalsErrorRetry, roomApprovalsReadError, shownRoomApprovalsError, watchRoomApprovals, type Clock,
} from '@/lib/room-approvals-read';
import { memberIdentityLine } from '@/lib/member-identity';
import { linkCountLabel } from '@/components/wiki-marks';
import { css } from './theme-tokens';

const SRC = fileURLToPath(new URL('../', import.meta.url));
const source = (relative: string) => readFileSync(join(SRC, relative), 'utf8').replace(/\r\n/g, '\n');
/** A "<" that opens or closes a tag: never in a preview. */
const TAG = /<\/?[A-Za-z!]|<\/?$/;

// ───── Q01: the Home Unread preview strips the markup first, then cuts ─────

test('Q01: a preview cut in the middle of a closing tag shows the words, never the cut tag', () => {
  assert.equal(unreadPreview('<p>Last check of the in-app banner copy before it goes live. All good from me.</'),
    'Last check of the in-app banner copy before it goes live. All good from me.');
  assert.equal(unreadPreview("<p>Aria, thank you for everything this month. The copy is the best we've had.</p"),
    "Aria, thank you for everything this month. The copy is the best we've had.");
  // Cut inside an opening tag, inside an attribute, or right after "<".
  assert.equal(unreadPreview('<p>See the brief</p><p>and the <a href="https://exa'), 'See the brief and the');
  assert.equal(unreadPreview('<p>Done</p><'), 'Done');
  assert.equal(unreadPreview('<p>Done</p><br/'), 'Done');
  for (const cut of ['</', '</p', '</str', '<p class="x', '<', '<!-']) {
    const shown = unreadPreview(`<p>Ready for <strong>review</strong> today${cut}`);
    assert.equal(shown, 'Ready for review today', cut);
    assert.doesNotMatch(shown, TAG, cut);
  }
});

test('Q01: Markdown and entities read as words, an entity cut in half is dropped, and a lone "<" the person typed stays', () => {
  assert.equal(unreadPreview('<p>**Ship** it, see [the notes](https://x.test) and `code`</p><p>_next_</'), 'Ship it, see the notes and code next');
  assert.equal(unreadPreview('<p>Fish &amp; chips &#39;tonight&#39; &lt;3</p><p>R&amp;D &am'), "Fish & chips 'tonight' <3 R&D");
  assert.equal(dropCutMarkup('Q&A at &#3'), 'Q&A at ');
  // Text the person wrote, not a tag: kept.
  assert.equal(unreadPreview('a < b and 2 <3'), 'a < b and 2 <3');
  assert.equal(unreadPreview('Tom & Jerry'), 'Tom & Jerry');
  assert.equal(unreadPreview(null), '');
});

test('Q01: a long message is cut after stripping, to the card\'s length, with an ellipsis and no tag', () => {
  const long = `<p>${'Release candidate is on staging, please click around and file anything odd. '.repeat(8)}</p><p>more</p>`;
  const shown = unreadPreview(long);
  assert.ok(Array.from(shown).length <= 80, `${Array.from(shown).length} characters`);
  assert.ok(shown.endsWith('…'));
  assert.ok(shown.startsWith('Release candidate is on staging'));
  assert.doesNotMatch(shown, TAG);
  // The tags never count toward the length: a short message in many tags is shown whole.
  assert.equal(unreadPreview(`${'<p><strong><em>'.repeat(10)}Hi${'</em></strong></p>'.repeat(10)}`), 'Hi');
  // Emoji are never cut in half.
  assert.equal(Array.from(unreadPreview('🎉'.repeat(100))).length, 80);
});

test('Q01: the Unread card shows unreadPreview', () => {
  const card = source('app/(app)/dashboard/widgets/unread.tsx');
  assert.ok(card.includes('{unreadPreview(s.last_message)}'));
  assert.doesNotMatch(card, /attentionPreview\(s\.last_message\)/);
});

// ───── Q06: one read per conversation, cancelled on a switch, a 429 retried once quietly ─────

function fakeClock() {
  let now = 0;
  let waits: { at: number; resolve: () => void }[] = [];
  let timers: { at: number; run: () => void }[] = [];
  const clock: Clock & { advance: (ms: number) => Promise<void>; pendingTimers: () => number } = {
    now: () => now,
    wait: (ms) => new Promise<void>((resolve) => { waits.push({ at: now + ms, resolve }); }),
    set: (run, ms) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; },
    clear: (timer) => { timers = timers.filter((t) => t !== timer); },
    hidden: () => false,
    random: () => 0.5,
    async advance(ms) {
      now += ms;
      const dueWaits = waits.filter((w) => w.at <= now);
      waits = waits.filter((w) => w.at > now);
      dueWaits.forEach((w) => w.resolve());
      const dueTimers = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      dueTimers.forEach((t) => t.run());
      for (let i = 0; i < 30; i++) await Promise.resolve();
    },
    pendingTimers: () => timers.length,
  };
  return clock;
}
const limited = (seconds: string) => roomApprovalsReadError({ status: 429, headers: new Headers({ 'Retry-After': seconds }) }, 'pending actions');
const room = (id: string) => `/api/agent/actions/pending-by-space?space_id=${id}`;

test('Q06: two quick switches make one read per conversation in flight, and cancel the older ones', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const calls: string[] = [];
  const signals: Record<string, AbortSignal> = {};
  // A read that never answers on its own: only its cancel ends it.
  const hanging = (key: string) => (signal: AbortSignal) => { calls.push(key); signals[key] = signal; return new Promise<never>(() => {}); };
  const [A, B, C] = [room('defty'), room('scout'), room('forge')];
  let leave = watchRoomApprovals(A, clock);
  const a = readRoomApprovals(A, hanging(A), clock);
  // Defty → Scout → Forge, faster than a read answers.
  leave(); leave = watchRoomApprovals(B, clock);
  const b = readRoomApprovals(B, hanging(B), clock);
  leave(); leave = watchRoomApprovals(C, clock);
  const c = readRoomApprovals(C, hanging(C), clock);
  // Forge asked again meanwhile (its thread panel, a focus): the same read.
  assert.equal(readRoomApprovals(C, hanging(C), clock), c);
  await clock.advance(0);
  assert.deepEqual(calls, [A, B, C], 'one request per conversation');
  await assert.rejects(a, (error) => isAbortedRead(error));
  await assert.rejects(b, (error) => isAbortedRead(error));
  assert.equal(signals[A]!.aborted, true, 'the request itself is aborted');
  assert.equal(signals[B]!.aborted, true);
  assert.equal(signals[C]!.aborted, false, 'the conversation on screen keeps its read');
  // A view that comes straight back (React remounting the room) keeps the read.
  leave(); leave = watchRoomApprovals(C, clock);
  await clock.advance(0);
  assert.equal(signals[C]!.aborted, false);
  leave();
  await clock.advance(0);
  assert.equal(signals[C]!.aborted, true);
  await assert.rejects(c, (error) => isAbortedRead(error));
  resetRoomApprovalsReads(clock);
});

test('Q06: a 429 with Retry-After is read again once, quietly, after that delay with back-off, and no error is shown', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const answers: Array<() => Promise<string>> = [() => Promise.reject(limited('3')), () => Promise.resolve('cards')];
  let calls = 0;
  let failed: unknown = null;
  const read = readRoomApprovals(room('scout'), () => { calls += 1; return answers.shift()!(); }, clock);
  read.catch((error) => { failed = error; });
  await clock.advance(0);
  assert.equal(calls, 1);
  await clock.advance(3_000);
  assert.equal(calls, 1, 'not before Retry-After');
  assert.equal(failed, null, 'nothing reached the list meanwhile');
  // Back-off: Retry-After plus a spread (half a second here), so limited tabs do not come back together.
  await clock.advance(500);
  assert.equal(calls, 2);
  assert.equal(await read, 'cards');
  assert.equal(failed, null, 'the list never saw an error');
  // Other rooms asked for inside the Retry-After waited for it too, then read once.
  resetRoomApprovalsReads(clock);
});

test('Q06: a 429 whose quiet retry also fails shows the error, with Retry', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  let calls = 0;
  const read = readRoomApprovals(room('jonah'), () => { calls += 1; return Promise.reject(limited('2')); }, clock);
  read.catch(() => undefined);
  await clock.advance(0);
  assert.equal(calls, 1);
  // Retry-After (2 s) plus the spread (half a second).
  await clock.advance(2_500);
  assert.equal(calls, 2, 'one quiet retry');
  await clock.advance(60_000);
  assert.equal(calls, 2, 'and no more from the read itself');
  const error = await read.then(() => null, (e: unknown) => e);
  assert.ok(isRateLimitedRead(error));
  assert.equal(shownRoomApprovalsError(error), error, 'the list shows it');
  // SWR keeps reading it on its own, after the Retry-After, and the room shows Retry meanwhile.
  roomApprovalsErrorRetry(error as Error, room('jonah'), { isVisible: () => true }, () => undefined, { retryCount: 1, dedupe: true }, clock);
  assert.equal(clock.pendingTimers(), 1);
  const chat = source('components/space-chat.tsx');
  assert.match(chat, /\{pendingActionsError && \(\s*<ChatLoadError\s+message="Could not load approvals\."\s+onRetry=/);
  resetRoomApprovalsReads(clock);
});

test('Q06: a cancelled read never shows an error, and is not retried', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  let calls = 0;
  const key = room('scout');
  const leave = watchRoomApprovals(key, clock);
  // Refused once, then the person moves on during the quiet wait.
  const read = readRoomApprovals(key, () => { calls += 1; return Promise.reject(limited('5')); }, clock);
  read.catch(() => undefined);
  await clock.advance(1_000);
  leave();
  await clock.advance(10_000);
  assert.equal(calls, 1, 'the quiet retry was cancelled with its room');
  const error = await read.then(() => null, (e: unknown) => e);
  assert.ok(error instanceof RoomApprovalsReadAborted);
  assert.equal(isRateLimitedRead(error), false);
  assert.equal(shownRoomApprovalsError(error), undefined, 'no "Could not load approvals."');
  roomApprovalsErrorRetry(error as Error, key, { isVisible: () => true }, () => undefined, { retryCount: 1, dedupe: true }, clock);
  assert.equal(clock.pendingTimers(), 0, 'and no retry for a room nobody shows');
  // Both lists, in the channel and its thread panel, are read through the hook that hides it and cancels on a switch.
  const hook = source('hooks/use-room-receipts.ts');
  assert.ok(hook.includes('error: shownRoomApprovalsError(error)'));
  assert.equal((hook.match(/useRoomApprovalsView\(key\);/g) ?? []).length, 2, 'pending list and receipts');
  assert.equal((hook.match(/roomPendingApprovalsRequest\(url, undefined, signal\)/g) ?? []).length, 2);
  resetRoomApprovalsReads(clock);
});

// ───── N01: a human is never labelled an agent ─────

test('N01: with the email hidden a human shows their role or nothing, never "Agent employee"; an agent keeps its label', () => {
  for (const role of ['owner', 'admin', 'member', 'guest']) {
    const line = memberIdentityLine({ email: null, kind: 'human', role });
    assert.equal(line, role[0]!.toUpperCase() + role.slice(1));
    assert.notEqual(line, 'Agent employee');
  }
  assert.equal(memberIdentityLine({ email: '', kind: 'human', role: '' }), '');
  assert.equal(memberIdentityLine({ email: null, kind: 'human', role: 'something-new' }), '');
  assert.equal(memberIdentityLine({ email: 'kai@example.test', kind: 'human', role: 'admin' }), 'kai@example.test');
  assert.equal(memberIdentityLine({ email: null, kind: 'agent', role: 'member' }), 'Agent employee');
  const people = source('app/(app)/settings/members/page.tsx');
  assert.ok(people.includes('{memberIdentityLine(detail.member)}'));
  assert.ok(!people.includes("detail.member.email || 'Agent employee'"), 'the old fallback is gone');
});

// ───── N02 and N03: the words ─────

test('N02: Knowledge → Pages says "1 link" and "2 links"', () => {
  assert.equal(linkCountLabel(1), '1 link');
  assert.equal(linkCountLabel(2), '2 links');
  assert.equal(linkCountLabel(12), '12 links');
  const knowledge = source('app/(app)/knowledge/page.tsx');
  assert.ok(knowledge.includes('{linkCountLabel(entry.link_count)}'));
  assert.doesNotMatch(knowledge, /\{entry\.link_count\} links/);
});

test('N03: People detail calls the metric "Knowledge pages", as the navigation does', () => {
  const people = source('app/(app)/settings/members/page.tsx');
  assert.ok(people.includes('label="Knowledge pages"'));
  assert.ok(!people.includes('Wiki pages'));
});

// ───── N04: every spinner stands still under reduced motion ─────

/** Every source file of the app, tests aside. */
function appFiles(dir = SRC): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'ui-tests' || name === 'node_modules' ? [] : appFiles(path);
    return /\.(tsx?|css)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

test('N04: under reduced motion every spinner is a still icon: .animate-spin and the busy ring both stop', () => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const reduced = [...plain.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]!).join('\n');
  assert.match(reduced, /\.animate-spin \{ animation: none; \}/, 'the spin utility stops');
  assert.match(reduced, /\[aria-busy="true"\]::before \{ animation: none; \}/, 'the busy ring stops');
  // The rule is unlayered, so it wins over Tailwind's utilities layer.
  const spinRule = plain.indexOf('.animate-spin { animation: none; }');
  const before = plain.slice(0, spinRule);
  const depth = (before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length;
  assert.equal(depth, 1, 'inside its @media only, not inside an @layer');
  // The only turning keyframe is the busy ring's, and only the busy-ring selectors use it.
  const turning = [...plain.matchAll(/@keyframes ([\w-]+) \{[^}]*rotate/g)].map((m) => m[1]);
  assert.deepEqual(turning, ['deft-busy']);
  // Every spinner in the app is one of the two: an `animate-spin` class (stopped above) or a busy ring. None turns by
  // an inline animation, an arbitrary animate-[…spin…] class or its own keyframes, which the rule would not reach.
  const spinners: string[] = [];
  for (const file of appFiles()) {
    const text = readFileSync(file, 'utf8');
    if (/\.css$/.test(file)) continue;
    assert.doesNotMatch(text, /animate-\[[^\]]*(spin|rotate)/, file);
    assert.doesNotMatch(text, /animation(Name)?\s*:\s*['"`][^'"`]*(spin|rotate|deft-busy)/, file);
    for (const [at, line] of text.split('\n').entries()) if (/\banimate-spin\b/.test(line)) spinners.push(`${file.slice(SRC.length)}:${at + 1}`);
  }
  assert.ok(spinners.length > 50, `${spinners.length} spinners found`);
});

test('N04: the Knowledge loading spinner keeps its status words while it stands still', () => {
  const knowledge = source('app/(app)/knowledge/page.tsx');
  const spinner = knowledge.slice(knowledge.indexOf('const spinner = (label: string) => ('), knowledge.indexOf('const spinner = (label: string) => (') + 300);
  assert.match(spinner, /role="status" aria-label=\{label\}/);
  assert.match(spinner, /<Loader2 [^>]*className="animate-spin"/);
});
