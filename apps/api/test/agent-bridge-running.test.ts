import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  PERSONAL_PROGRAM_CAPABILITY,
  checkPersonalProgram,
  listSavedAgents,
  runCli,
  saveAgent,
  type FetchLike,
  type ProgramState,
  type SpawnLike,
} from '../../../packages/agent-bridge/src/index.js';

/** What the window of @claude or @codex says while it runs: started twice, paused, removed, stopped, signed out. */
const KEY = `deft_ch_${'c'.repeat(43)}`;

function home(t: TestContext): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'deft-home-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  saveAgent(folder, {
    name: 'Claude',
    agent: 'claude',
    kind: 'claude-code',
    workspace: 'one.example.test',
    channelUrl: 'https://one.example.test/api/agent-channel/v1',
    channelToken: KEY,
    mcpUrl: 'https://one.example.test/api/mcp/v1',
    mcpToken: `deft_${'a1'.repeat(32)}`,
  });
  return folder;
}

interface FakeEvent { id: string; content: string; claimedBy?: string; done?: boolean }

/** The part of Deft one agent talks to: the last program that connected is the one that gets work. */
function workspace() {
  const deft = {
    state: 'active' as 'active' | 'unhealthy' | 'paused' | 'removed' | 'new code',
    worker: null as string | null,
    since: '2026-12-01T09:15:00.000Z',
    online: false,
    events: [] as FakeEvent[],
    replies: [] as Array<{ event: string; content: string }>,
    seen: [] as Array<{ path: string; worker: string | null; body: Record<string, unknown> | null }>,
  };
  const refused: Record<string, [number, string, string]> = {
    unhealthy: [403, 'AGENT_UNHEALTHY', 'Deft stopped Claude after repeated errors. An owner or admin can restart it on its Usage page.'],
    paused: [403, 'AGENT_PAUSED', 'This agent is paused in Deft.'],
    removed: [401, 'AGENT_REMOVED', 'This agent was removed from Deft.'],
    'new code': [401, 'UNAUTHORIZED', 'Invalid channel bearer token'],
  };
  const fetchImpl: FetchLike = async (input, init) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    const route = url.pathname.replace('/api/agent-channel/v1', '');
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    const worker = url.searchParams.get('worker_id') ?? (body?.worker_id as string | undefined) ?? null;
    deft.seen.push({ path: route, worker, body });
    if (deft.state !== 'active') {
      const [status, code, error] = refused[deft.state]!;
      return Response.json({ error, code }, { status });
    }
    if (route === '/connect') {
      assert.ok(url.searchParams.get('capabilities')!.split(',').includes(PERSONAL_PROGRAM_CAPABILITY));
      const replaced = deft.online && deft.worker !== worker ? { worker_id: deft.worker, since: deft.since } : null;
      deft.worker = worker;
      deft.online = true;
      return Response.json({
        ok: true,
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        employee: { id: 'emp-1', slug: 'claude', owner_user_id: 'owner-1', access_preset: 'private', allowed_user_count: 0 },
        replaced,
      });
    }
    if (route === '/events') {
      if (worker !== deft.worker) {
        return Response.json({ error: 'This agent was started somewhere else.', code: 'AGENT_STARTED_ELSEWHERE', worker_id: deft.worker }, { status: 409 });
      }
      const next = deft.events.find((event) => !event.claimedBy);
      if (next) next.claimedBy = worker!;
      return Response.json({
        ok: true,
        events: next ? [{
          id: next.id, kind: 'message.created', source_kind: 'message', space_id: 'space-1', actor_user_id: 'owner-1',
          payload: { content: next.content }, status: 'delivered', claim_token: `claim-${next.id}`,
        }] : [],
      });
    }
    if (route === '/status' && body?.state === 'offline' && worker === deft.worker) deft.online = false;
    if (route === '/reply') deft.replies.push({ event: String(body!.event_id), content: String(body!.content) });
    return Response.json({ ok: true, event: { id: body?.event_id ?? 'none' } });
  };
  return { deft, fetchImpl };
}

/** Claude Code that answers when it is told to. */
function program() {
  const waiting: Array<(signedOut?: boolean) => void> = [];
  let started = 0;
  const spawnImpl: SpawnLike = () => {
    started += 1;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null,
      kill: () => { setImmediate(() => child.emit('close', null)); return true; },
    });
    waiting.push((signedOut) => {
      if (signedOut) child.stderr.end('Not logged in');
      else child.stdout.end('The answer.');
      setImmediate(() => { child.exitCode = signedOut ? 1 : 0; child.emit('close', child.exitCode); });
    });
    return child as unknown as ReturnType<SpawnLike>;
  };
  return { spawnImpl, signOut: () => waiting.shift()!(true), answer: () => waiting.splice(0).forEach((done) => done()), get started() { return started; } };
}

/** One open window. */
function open(t: TestContext, homeDir: string, fetchImpl: FetchLike, options: {
  spawnImpl?: SpawnLike; checkProgram?: () => Promise<ProgramState>; answers?: Array<string | null>;
} = {}) {
  const lines: string[] = [];
  const closed = new AbortController();
  t.after(() => closed.abort());
  const answers = [...(options.answers ?? [])];
  let exitCode: number | null = null;
  const done = runCli(['--claude-code'], { DEFT_POLL_INTERVAL_MS: '5' }, {
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
    fetchImpl,
    spawnImpl: options.spawnImpl,
    checkProgram: options.checkProgram,
    askSecret: async () => answers.shift() ?? null,
    signal: closed.signal,
    homeDir,
  }).then((code) => { exitCode = code; return code; });
  return { lines, done, stop: () => closed.abort(), get exitCode() { return exitCode; }, get text() { return lines.join('\n'); } };
}

async function until(what: string, ready: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never happened: ${what}`);
}

test('the second start takes over: it says since when the first one runs, and the first one says why it stops', async (t) => {
  const homeDir = home(t);
  const { deft, fetchImpl } = workspace();
  const claude = program();
  const first = open(t, homeDir, fetchImpl, claude);
  await until('the first window runs', () => first.text.includes('Claude is running.'));
  assert.equal(first.text.includes('already running'), false);
  deft.events.push({ id: 'question-1', content: '@Claude one' });
  await until('the first window works', () => claude.started === 1);

  const second = open(t, homeDir, fetchImpl, claude);
  await until('the second window runs', () => second.text.includes('Claude is running.'));
  const told = second.lines.filter((line) => line.includes('already running'));
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^Claude was already running in another window on this computer \(since .*\d.*\)\. This window takes over and that one stops\.$/);

  // The first window finishes the answer it is working on, and then takes no more work.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(first.exitCode, null);
  claude.answer();
  assert.equal(await first.done, 0);
  assert.deepEqual(deft.replies, [{ event: 'question-1', content: 'The answer.' }]);
  assert.equal(first.lines.at(-1), 'Claude was started in another window on this computer, so this one has stopped.');
  assert.equal(first.text.includes('[deft-agent-bridge]'), false, 'one plain line, no technical ones');

  deft.events.push({ id: 'question-2', content: '@Claude two' });
  await until('the second window works', () => claude.started === 2);
  claude.answer();
  await until('the second answer', () => deft.replies.length === 2);
  assert.equal(second.exitCode, null);
  assert.equal(deft.online, true, 'the window that stopped does not report the agent as offline');
});

test('another computer counts too, and is called that', async (t) => {
  const { deft, fetchImpl } = workspace();
  const here = open(t, home(t), fetchImpl);
  await until('this one runs', () => here.text.includes('Claude is running.'));
  // The home folder stands for the computer: the program never sends the name of either.
  const there = open(t, home(t), fetchImpl);
  assert.equal(await here.done, 0);
  assert.match(there.text, /Claude was already running on another computer \(since /);
  assert.equal(here.lines.at(-1), 'Claude was started on another computer, so this one has stopped.');
  const sent = JSON.stringify(deft.seen);
  assert.equal(sent.includes(path.basename(tmpdir())) || sent.toLowerCase().includes((process.env.COMPUTERNAME ?? 'no-name').toLowerCase()), false);
});

test('a clean stop says so, tells Deft, and the next start does not think it still runs', async (t) => {
  const homeDir = home(t);
  const { deft, fetchImpl } = workspace();
  const first = open(t, homeDir, fetchImpl);
  await until('it runs', () => first.text.includes('Claude is running.'));
  first.stop();
  assert.equal(await first.done, 0);
  assert.equal(first.lines.at(-1), 'Claude has stopped.');
  assert.equal(deft.online, false);
  const second = open(t, homeDir, fetchImpl);
  await until('it runs again', () => second.text.includes('Claude is running.'));
  assert.equal(second.text.includes('already running'), false);
});

test('a stop does not wait for a Deft that no longer answers', async (t) => {
  const homeDir = home(t);
  const { fetchImpl } = workspace();
  const silent: FetchLike = (input, init) => String(input).endsWith('/status')
    ? new Promise((_, reject) => { init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }); })
    : fetchImpl(input, init);
  const window = open(t, homeDir, silent);
  await until('it runs', () => window.text.includes('Claude is running.'));
  const asked = Date.now();
  window.stop();
  assert.equal(await window.done, 0);
  assert.ok(Date.now() - asked < 5_000);
  assert.equal(window.lines.at(-1), 'Claude has stopped.');
});

test('paused while it runs: it says so once, waits, and carries on after Resume without a code', async (t) => {
  const homeDir = home(t);
  const { deft, fetchImpl } = workspace();
  const claude = program();
  const window = open(t, homeDir, fetchImpl, claude);
  await until('it runs', () => window.text.includes('Claude is running.'));
  deft.state = 'paused';
  await until('it says paused', () => window.text.includes('paused'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(window.exitCode, null);
  assert.deepEqual(window.lines.filter((line) => line.includes('paused')), [
    'This agent is paused in Deft. Leave this window open: it carries on by itself after Resume.',
  ]);
  const looks = deft.seen.length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(deft.seen.length - looks <= 5, 'it asks less often while it is paused');

  deft.state = 'active';
  deft.events.push({ id: 'question-1', content: '@Claude hello again' });
  await until('it works again', () => claude.started === 1);
  claude.answer();
  await until('the answer', () => deft.replies.length === 1);
  assert.equal(window.lines.filter((line) => line === 'This agent is running again.').length, 1);
  assert.equal(window.text.includes('setup code'), false);
  assert.equal(window.text.includes('[deft-agent-bridge]'), false);
  assert.equal(listSavedAgents(homeDir).length, 1);
});

test('started while paused: the same line, and it runs after Resume', async (t) => {
  const homeDir = home(t);
  const { deft, fetchImpl } = workspace();
  deft.state = 'paused';
  const window = open(t, homeDir, fetchImpl);
  await until('it says paused', () => window.text.includes('paused'));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(window.lines, ['This agent is paused in Deft. Leave this window open: it carries on by itself after Resume.']);
  deft.state = 'active';
  await until('it runs', () => window.text.includes('Claude is running.'));

  deft.state = 'paused';
  const stopped = open(t, homeDir, fetchImpl);
  await until('it says paused', () => stopped.text.includes('paused'));
  stopped.stop();
  assert.equal(await stopped.done, 0, 'it can be stopped while it waits');
  assert.equal(stopped.lines.at(-1), 'Claude has stopped.');
});

test('removed: one line and it ends, while it runs and at the start, and the next start asks for a code', async (t) => {
  const homeDir = home(t);
  const { deft, fetchImpl } = workspace();
  const window = open(t, homeDir, fetchImpl);
  await until('it runs', () => window.text.includes('Claude is running.'));
  const before = window.lines.length;
  deft.state = 'removed';
  assert.equal(await window.done, 1);
  assert.deepEqual(window.lines.slice(before), ['Claude was removed from Deft, so this has stopped. Its keys are gone from this computer too.']);
  assert.deepEqual(listSavedAgents(homeDir), []);

  const again = home(t);
  const atStart = open(t, again, fetchImpl);
  assert.equal(await atStart.done, 1);
  assert.deepEqual(atStart.lines, ['Claude was removed from Deft, so this has stopped. Its keys are gone from this computer too.']);
  assert.deepEqual(listSavedAgents(again), []);
});

test('a new setup code made while it runs: one line that says what to do', async (t) => {
  const { deft, fetchImpl } = workspace();
  const window = open(t, home(t), fetchImpl);
  await until('it runs', () => window.text.includes('Claude is running.'));
  const before = window.lines.length;
  deft.state = 'new code';
  assert.equal(await window.done, 1);
  assert.equal(window.lines.length, before + 1);
  assert.match(window.lines.at(-1)!, /^Deft does not accept these keys any more\. Start it again and paste a new setup code from the agent's Developer page in Deft\.$/);
});

test('it says at the start when Claude Code is signed out or missing', async (t) => {
  const { fetchImpl } = workspace();
  const signedOut = open(t, home(t), fetchImpl, { checkProgram: async () => 'signed-out' });
  await until('signed out', () => signedOut.text.includes('Claude Code is signed out'));
  signedOut.stop();
  await signedOut.done;
  assert.match(signedOut.text, /Claude Code is signed out on this computer, so it cannot answer yet\. In another window, run: claude auth login\n/);

  const missing = open(t, home(t), fetchImpl, { checkProgram: async () => 'missing' });
  assert.equal(await missing.done, 1);
  assert.equal(missing.lines.at(-1), 'Claude Code was not found on this computer. Install it and sign in, then start this again.');
  assert.equal(missing.text.includes('is running'), false);

  const fine = open(t, home(t), fetchImpl, { checkProgram: async () => 'ready' });
  await until('it runs', () => fine.text.includes('Claude is running.'));
  assert.equal(fine.text.includes('signed out'), false);
});

test('the window tells Deft when the program is missing, signed out and ready again', async (t) => {
  const { deft, fetchImpl } = workspace();
  const homeDir = home(t);
  const missing = open(t, homeDir, fetchImpl, { checkProgram: async () => 'missing' });
  assert.equal(await missing.done, 1);
  assert.ok(deft.seen.some(call => call.body?.program_state === 'not_installed'));
  let state: ProgramState = 'signed-out';
  const window = open(t, homeDir, fetchImpl, { checkProgram: async () => state });
  await until('sign-out reported', () => deft.seen.some(call => call.body?.program_state === 'signed_out'));
  assert.equal(deft.seen.some(call => call.path === '/events'), false);
  state = 'ready';
  await until('ready again', () => deft.seen.some(call => call.body?.program_state === 'ready'));
  await until('looking for work', () => deft.seen.some(call => call.path === '/events'));
  window.stop();
  assert.equal(await window.done, 0);
});

test('an Access change stops a waking window without saying another one started', async (t) => {
  const { fetchImpl } = workspace();
  const window = open(t, home(t), async (input, init) => {
    if (String(input).includes('/events?')) {
      return Response.json({ error: 'Access changed', code: 'AGENT_ACCESS_CHANGED' }, { status: 409 });
    }
    return fetchImpl(input, init);
  });
  await until('change explained', () => window.exitCode !== null || window.text.includes('poll:'));
  assert.equal(window.exitCode, 0);
  assert.match(window.text, /Access to Claude changed in Deft/);
  assert.doesNotMatch(window.text, /started somewhere/);
});

test('a laptop three minutes ahead of Deft can still answer', async (t) => {
  const { deft, fetchImpl } = workspace();
  const cli = program();
  deft.events.push({ id: 'clock', content: 'hello' });
  const window = open(t, home(t), async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!/\/(ack|status)$/.test(String(input))) return response;
    // The handler reports progress before launching the program, renewing its lease.
    const body = await response.json() as { event: Record<string, unknown> };
    const expiry = new Date(Date.now() - 60_000).toISOString();
    body.event.lease_expires_at = expiry;
    return Response.json({ ...body, lease_expires_at: expiry, lease_ms: 120_000 });
  }, { spawnImpl: cli.spawnImpl });
  await until('handler starts', () => cli.started === 1 || window.text.includes('lease_expired'));
  await new Promise(resolve => setTimeout(resolve, 25));
  cli.answer();
  await until('clock result', () => deft.replies.length === 1 || window.text.includes('lease_expired'));
  assert.equal(deft.replies.length, 1);
  window.stop();
  assert.equal(await window.done, 0);
});

test('signing out during a run pauses new questions until sign-in and reports both changes', async (t) => {
  const { deft, fetchImpl } = workspace();
  const cli = program();
  let state: ProgramState = 'ready';
  deft.events.push({ id: 'q1', content: 'one' }, { id: 'q2', content: 'two' });
  const window = open(t, home(t), fetchImpl, { spawnImpl: cli.spawnImpl, checkProgram: async () => state });
  await until('first question starts', () => cli.started === 1);
  state = 'signed-out';
  cli.signOut();
  await until('two sign-out reports', () => deft.seen.filter(call => call.body?.program_state === 'signed_out').length >= 2);
  assert.equal(cli.started, 1);
  assert.equal(deft.seen.filter(call => call.path === '/events').length, 1);
  assert.equal(window.lines.filter(line => line.includes('Work is paused')).length, 1);
  state = 'ready';
  await until('next question starts', () => cli.started === 2);
  assert.ok(deft.seen.some(call => call.body?.program_state === 'ready'));
  assert.equal(window.lines.filter(line => line.includes('Keep this window open')).length, 2);
  cli.answer();
  await until('second reply', () => deft.replies.some(reply => reply.event === 'q2'));
  window.stop();
  assert.equal(await window.done, 0);
});

test('a server with the older status format refuses the new field just once and work resumes', async (t) => {
  const { deft, fetchImpl } = workspace();
  let rejected = 0;
  let accepted = 0;
  let state: ProgramState = 'signed-out';
  const window = open(t, home(t), async (input, init) => {
    if (String(input).endsWith('/status')) {
      if ('program_state' in JSON.parse(String(init!.body))) {
        rejected++;
        return Response.json({ error: 'Unknown field', code: 'VALIDATION_ERROR' }, { status: 400 });
      }
      accepted++;
    }
    return fetchImpl(input, init);
  }, { checkProgram: async () => state });
  await until('older server accepts status', () => accepted > 0);
  state = 'ready';
  await until('ready and polling', () => accepted > 1 && deft.seen.some(call => call.path === '/events'));
  assert.equal(rejected, 1);
  window.stop();
  assert.equal(await window.done, 0);
});

test('when Deft stops the agent the window explains, waits and resumes', async (t) => {
  const { deft, fetchImpl } = workspace();
  deft.state = 'unhealthy';
  const window = open(t, home(t), fetchImpl);
  await until('stopped by Deft', () => window.lines.length > 0);
  const explanation = 'Deft stopped Claude after repeated errors. An owner or admin can restart it on its Usage page.';
  assert.deepEqual(window.lines, [explanation]);
  assert.equal(window.exitCode, null);
  deft.state = 'active';
  await until('running', () => window.text.includes('Claude is running.'));
  deft.state = 'unhealthy';
  await until('stopped again', () => window.lines.filter(line => line === explanation).length === 2);
  deft.state = 'active';
  await until('running again', () => window.text.includes('running again'));
  window.stop();
  assert.equal(await window.done, 0);
});

test('the window asks the user to close an older copy', async (t) => {
  const { fetchImpl } = workspace();
  const window = open(t, home(t), async (url, init) => {
    const response = await fetchImpl(url, init);
    if (!String(url).includes('/connect?')) return response;
    return Response.json({ ...await response.json() as object, older_program_running: true });
  });
  await until('it runs', () => window.text.includes('is running.'));
  assert.match(window.text, /older.*still running.*close/i);
});

test('Ctrl+C during the sign-in check never prompts for a setup code', async (t) => {
  const homeDir = mkdtempSync(path.join(tmpdir(), 'deft-home-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const stop = new AbortController();
  let asked = false;
  const result = await runCli(['--claude-code'], {}, {
    homeDir, signal: stop.signal, stdout: () => {}, stderr: () => {},
    checkProgram: async () => { stop.abort(); return 'unknown'; },
    askSecret: async () => { asked = true; return null; },
  });
  assert.deepEqual([asked, result], [false, 0]);
});

test('whether the program is signed in is asked from the program itself', async () => {
  const asked: string[][] = [];
  const answering = (exitCode: number, stdout: string): SpawnLike => (_command, args) => {
    asked.push([...args]);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true,
    });
    setImmediate(() => { child.stdout.end(stdout); setImmediate(() => child.emit('close', exitCode)); });
    return child as unknown as ReturnType<SpawnLike>;
  };
  const check = (kind: 'claude-code' | 'codex', spawnImpl: SpawnLike) => checkPersonalProgram({ kind, spawnImpl, executable: '/bin/program', env: {}, platform: 'linux' });
  assert.equal(await check('claude-code', answering(0, '{"loggedIn": true}')), 'ready');
  assert.equal(await check('claude-code', answering(1, '{\n  "loggedIn": false\n}')), 'signed-out');
  assert.equal(await check('codex', answering(0, 'Logged in using ChatGPT')), 'ready');
  assert.equal(await check('codex', answering(1, 'Not logged in')), 'signed-out');
  assert.equal(await check('claude-code', answering(1, 'error: unknown command')), 'unknown', 'an older program that cannot say is not called signed out');
  assert.equal(await check('codex', () => { throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }); }), 'missing');
  assert.deepEqual(asked[0], ['auth', 'status']);
  assert.deepEqual(asked[2], ['login', 'status']);
});
