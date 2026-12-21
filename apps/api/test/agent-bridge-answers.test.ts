/**
 * A personal agent never goes quiet: when its run fails, the person who asked
 * gets one plain sentence in the same place, and the detail stays in the
 * window the bridge runs in. Anyone but the owner is told once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  createPersonalCliHandler, OWNER_ONLY_REPLY,
  type AgentChannelEvent, type PersonalCliRunnerOptions, type SpawnLike,
} from '../../../packages/agent-bridge/src/index.js';

const TOKEN = 'deft_ch_secret_0123456789';
const event = (overrides: Partial<AgentChannelEvent> = {}): AgentChannelEvent => ({
  id: 'event-1', kind: 'message.created', status: 'delivered', space_id: 'space-1', actor_user_id: 'owner',
  payload: { content: 'make it shorter' }, ...overrides,
});

/** Runs the handler with a real process in place of Claude Code or Codex. */
async function run(code: string, options: Partial<PersonalCliRunnerOptions> = {}, item = event()) {
  const notices: string[] = [];
  let runs = 0;
  const spawnImpl = ((_command, _args, spawnOptions) => {
    runs += 1;
    return spawn(process.execPath, ['-e', code], spawnOptions);
  }) as SpawnLike;
  const result = await createPersonalCliHandler({
    kind: 'claude-code', ownerUserId: 'owner', channelToken: TOKEN, spawnImpl, onNotice: (line) => notices.push(line), ...options,
  })(item, { signal: new AbortController().signal, runtimeRequestKey: 'request', reportProgress: async () => {} });
  return { result, notices, runs };
}

const exitWith = (text: string, stream = 'stdout') => `process.${stream}.write(${JSON.stringify(text)}, () => process.exit(1))`;

test('a run that fails answers in plain words and keeps the detail on this computer', async () => {
  const cases: Array<[string, Partial<PersonalCliRunnerOptions>, string, RegExp]> = [
    ['setInterval(() => {}, 1000)', { timeoutMs: 1_000 },
      'I could not finish this: it took longer than 1 second. Mention me again to retry.', /timed out/],
    ['', {}, 'I could not finish this: no answer came back. Mention me again to retry.', /without returning reply text/],
    [exitWith(`Error: ENOENT C:\\Users\\maya\\secret.txt ${TOKEN}`, 'stderr'), {},
      'I could not finish this: Claude Code stopped with an error. Mention me again to retry.', /secret\.txt \[REDACTED\]/],
    // What the installed programs print when they are signed out.
    [exitWith('Not logged in · Please run /login\n'), {},
      'I could not finish this: Claude Code is signed out on the computer I run on. Sign in again there, then mention me again.', /Please run \/login/],
    [exitWith('Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n', 'stderr'), { kind: 'codex' },
      'I could not finish this: Codex is signed out on the computer I run on. Sign in again there, then mention me again.', /codex login/],
    [exitWith("You've hit your usage limit. Try again at 3:00 PM."), { kind: 'codex' },
      "I could not finish this: my owner's Codex plan has reached its usage limit. Mention me again later.", /usage limit/],
  ];
  for (const [code, options, reply, notice] of cases) {
    const { result, notices } = await run(code, options);
    assert.equal(result?.replyContent, reply);
    assert.equal(result?.outcome, 'failed');
    assert.equal(result?.detail, reply, 'Deft is told no more than the person is');
    assert.match(notices.join('\n'), notice);
    assert.ok(!notices.join('\n').includes(TOKEN));
  }
});

test('the default time limit is three minutes and is said that way', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = run('setInterval(() => {}, 1000)');
  const ticking = setInterval(() => t.mock.timers.tick(60_000), 100);
  try {
    assert.match((await pending).result?.replyContent ?? '', /it took longer than 3 minutes\. Mention me again to retry\.$/);
  } finally {
    clearInterval(ticking);
  }
});

test('a missing program says so', async () => {
  const missing = await run('', { spawnImpl: ((_c, args, options) => spawn('deft-no-such-program', [...args], options)) as SpawnLike });
  assert.equal(missing.result?.replyContent,
    'I could not finish this: Claude Code did not start on the computer I run on. Check there that it is installed, then mention me again.');
});

test('a failed run after a status change is not announced', async () => {
  const { result, notices } = await run('process.exit(1)', {}, event({
    kind: 'task.status_changed', space_id: null, source_kind: 'task', source_id: 'task-1', payload: { task_id: 'task-1', new_status: 'todo' },
  }));
  assert.equal(result?.skipReply, true);
  assert.equal(result?.replyContent, undefined);
  assert.equal(result?.outcome, 'failed');
  assert.equal(notices.length, 1);
});

test('someone who is not the owner is answered once, and only when they asked', async () => {
  const task = { space_id: null, source_kind: 'task', source_id: 'task-1' };
  const other = { actor_user_id: 'sam' };
  const told = { earlier: [{ author: 'Claude', from_you: true, text: OWNER_ONLY_REPLY }] };
  const answered: Array<Partial<AgentChannelEvent>> = [
    {},
    { ...task, kind: 'task.assigned', payload: { title: 'Pick a name' } },
    { ...task, kind: 'task.commented', payload: { content: 'hi', mentioned_explicitly: true } },
    { space_id: null, kind: 'document.commented', source_kind: 'document_comment', source_id: 'comment-1', payload: { text: 'hi' } },
    // The same words from someone else do not count as told.
    { conversation: { earlier: [{ author: 'Sam', text: OWNER_ONLY_REPLY }] } },
  ];
  const quiet: Array<Partial<AgentChannelEvent>> = [
    { conversation: told },
    { conversation: { author_is_agent: true } },
    { payload: { content: 'a reply in a thread it was once in', followed: true } },
    { ...task, kind: 'task.commented', payload: { content: 'a comment on its task' } },
    { ...task, kind: 'task.status_changed', payload: { new_status: 'todo' } },
    { actor_user_id: null },
  ];
  for (const item of answered) {
    const { result, runs } = await run('', {}, event({ ...other, ...item }));
    assert.equal(result?.replyContent, OWNER_ONLY_REPLY, JSON.stringify(item));
    assert.equal(result?.outcome, 'cancelled');
    assert.equal(runs, 0);
  }
  for (const item of quiet) {
    const { result, runs } = await run('', {}, event({ ...other, ...item }));
    assert.equal(result?.replyContent, undefined, JSON.stringify(item));
    assert.equal(result?.skipReply, true);
    assert.equal(runs, 0);
  }
});
