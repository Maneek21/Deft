import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  askHidden,
  forgetAgent,
  listSavedAgents,
  matchSavedAgents,
  readSetupCode,
  redactSecrets,
  runCli,
  saveAgent,
  type FetchLike,
} from '../../../packages/agent-bridge/src/index.js';

/** The setup code of @claude and @codex: read, saved for one person, chosen by name, forgotten, never shown. */
const CHANNEL_KEY = `deft_ch_${'c'.repeat(43)}`;
const MCP_KEY = `deft_${'a1'.repeat(32)}`;

function settings(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Claude',
    agent: 'claude',
    kind: 'claude-code',
    channel_url: 'https://one.example.test/api/agent-channel/v1',
    channel_token: CHANNEL_KEY,
    mcp_url: 'https://one.example.test/api/mcp/v1',
    mcp_token: MCP_KEY,
    ...over,
  };
}
const code = (over?: Record<string, unknown>) => `deft_setup_${Buffer.from(JSON.stringify(settings(over))).toString('base64url')}`;
const at = (host: string, over: Record<string, unknown> = {}) => ({
  channel_url: `${host}/api/agent-channel/v1`, mcp_url: `${host}/api/mcp/v1`, ...over,
});

function home(t: TestContext): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'deft-home-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const savedFiles = (folder: string) => {
  try { return readdirSync(path.join(folder, '.deft', 'agents')).sort(); } catch { return []; }
};

/** A Deft that accepts one channel key and has no work; the first look for work stops the run. */
function workspace(stop: AbortController, accepts = CHANNEL_KEY) {
  const seen: Array<{ url: string; key: string }> = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const key = String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '');
    seen.push({ url, key });
    if (key !== accepts) return Response.json({ error: `Bad key ${key}`, code: 'UNAUTHORIZED' }, { status: 401 });
    if (url.includes('/connect')) {
      return Response.json({
        ok: true,
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        employee: { id: 'emp-1', slug: 'claude', owner_user_id: 'owner-1', access_preset: 'private', allowed_user_count: 0 },
      });
    }
    if (url.includes('/events')) setImmediate(() => stop.abort());
    return Response.json({ ok: true, events: [] });
  };
  return { fetchImpl, seen };
}

/** Runs the program as a person would, answering each question with the next of `answers`. */
async function run(argv: string[], options: {
  homeDir: string; answers?: Array<string | null>; env?: Record<string, string>; accepts?: string; terminal?: boolean;
}) {
  const stop = new AbortController();
  const server = workspace(stop, options.accepts);
  const answers = [...(options.answers ?? [])];
  const lines: string[] = [];
  let asked = 0;
  const exitCode = await runCli(argv, { DEFT_POLL_INTERVAL_MS: '5', ...options.env }, {
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
    fetchImpl: server.fetchImpl,
    signal: stop.signal,
    homeDir: options.homeDir,
    ...(options.terminal === false ? {} : {
      askSecret: async () => {
        asked += 1;
        return answers.shift() ?? null;
      },
    }),
  });
  const output = lines.join('\n');
  for (const secret of [CHANNEL_KEY, MCP_KEY, 'deft_setup_']) assert.equal(output.includes(secret), false, 'no key and no code is ever printed');
  return { exitCode, output, asked, seen: server.seen };
}

test('the start says what a message in Deft can reach, and a folder is a choice', async (t) => {
  const homeDir = home(t);
  saveAgent(homeDir, readSetupCode(code()));
  saveAgent(homeDir, readSetupCode(code({ name: 'Codex', agent: 'codex', kind: 'codex' })));
  const other = home(t);
  const plain = await run(['--claude-code'], { homeDir });
  assert.match(plain.output, /It has only the Deft tools: it cannot open files on this computer or run commands\./);
  const chosen = await run(['--claude-code', '--folder', homeDir], { homeDir, env: { DEFT_CLI_CWD: other } });
  assert.ok(chosen.output.includes(`It can read the files in ${homeDir}, and no other files.`), chosen.output);
  const changing = await run(['--claude-code'], { homeDir, env: { DEFT_CLI_CWD: other, DEFT_CLAUDE_PERMISSION_MODE: 'acceptEdits' } });
  assert.ok(changing.output.includes(`It can read and change the files in ${other}, and no other files.`), changing.output);
  // Codex cannot be kept inside a folder, so it does not start with one, whichever way it is given.
  for (const refused of [
    await run(['--codex', '--folder', homeDir], { homeDir }),
    await run(['--codex'], { homeDir, env: { DEFT_CLI_CWD: homeDir } }),
  ]) {
    assert.equal(refused.exitCode, 2);
    assert.match(refused.output, /^Codex could read files outside the folder you choose, so a folder works only with Claude Code\./);
    assert.equal(refused.seen.length, 0, 'it stops before it connects');
  }

  const missing = await run(['--claude-code', '--folder', path.join(homeDir, 'gone')], { homeDir });
  assert.equal(missing.exitCode, 2);
  assert.match(missing.output, /^There is no folder at .*gone\.$/);
  assert.equal(missing.seen.length, 0, 'it stops before it connects');
});

test('the first start asks for the code, keeps it for this person, and the second starts without asking', async (t) => {
  const homeDir = home(t);
  const first = await run(['--claude-code'], { homeDir, answers: [`  ${code()}\r\n`] });
  assert.equal(first.exitCode, 0, first.output);
  assert.equal(first.asked, 1);
  assert.match(first.output, /Claude is running\. Mention @claude in Deft/);
  assert.deepEqual(savedFiles(homeDir), ['claude@one.example.test.json']);
  if (process.platform !== 'win32') {
    const file = path.join(homeDir, '.deft', 'agents', 'claude@one.example.test.json');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  const second = await run(['--claude-code'], { homeDir });
  assert.equal(second.exitCode, 0, second.output);
  assert.equal(second.asked, 0);
  assert.ok(second.seen.every((request) => request.key === CHANNEL_KEY && request.url.startsWith('https://one.example.test/api/agent-channel/v1/')));
});

test('a code is accepted only with secure addresses of one workspace, and a refusal says nothing about its keys', () => {
  assert.equal(readSetupCode(code(at('http://localhost:3001'))).workspace, 'localhost:3001');
  assert.equal(readSetupCode(code(at('https://one.example.test/deft'))).workspace, 'one.example.test/deft');
  assert.equal(readSetupCode(code({ name: 'Claude\u001b[2J\u0007' })).name, 'Claude [2J', 'a name cannot control the terminal');
  const bad: Array<[string, Record<string, unknown>]> = [
    ['plain http', at('http://one.example.test')],
    ['plain http that only looks local', at('http://localhost.example.test')],
    ['two hosts', { mcp_url: 'https://two.example.test/api/mcp/v1' }],
    ['two ports', { mcp_url: 'https://one.example.test:444/api/mcp/v1' }],
    ['another path', { channel_url: 'https://one.example.test/api/other/v1' }],
    ['a sign-in in the address', at('https://user:pass@one.example.test')],
    ['a query', { mcp_url: 'https://one.example.test/api/mcp/v1?to=x' }],
    ['another scheme', at('file://one.example.test')],
    ['a key with a line break', { channel_token: `${CHANNEL_KEY}\nX: 1` }],
    ['no key', { mcp_token: '' }],
    ['a name that leaves the folder', { agent: '../claude' }],
    ['another program', { kind: 'shell' }],
  ];
  for (const [what, over] of bad) {
    assert.throws(() => readSetupCode(code(over)), (error: Error) => {
      assert.equal(/deft_(ch|setup)_|a1a1/.test(error.message), false, what);
      return true;
    }, what);
  }
  for (const text of ['', 'hello', MCP_KEY, 'deft_setup_', 'deft_setup_%%%', `deft_setup_${Buffer.from('null').toString('base64url')}`]) {
    assert.throws(() => readSetupCode(text), /That is not a setup code/);
  }
});

test('two agents and two workspaces are kept apart, chosen by name, and forgotten one at a time', async (t) => {
  const homeDir = home(t);
  saveAgent(homeDir, readSetupCode(code()));
  saveAgent(homeDir, readSetupCode(code(at('https://two.example.test'))));
  saveAgent(homeDir, readSetupCode(code({ agent: 'chatgpt', name: 'ChatGPT', kind: 'codex' })));
  assert.deepEqual(savedFiles(homeDir), ['chatgpt@one.example.test.json', 'claude@one.example.test.json', 'claude@two.example.test.json']);

  // The only Codex agent starts by itself; two Claude agents need a name.
  assert.equal((await run(['--codex'], { homeDir })).exitCode, 0);
  const unclear = await run(['--claude-code'], { homeDir });
  assert.equal(unclear.exitCode, 2);
  assert.match(unclear.output, /--agent:\n {2}claude@one\.example\.test\n {2}claude@two\.example\.test/);
  assert.equal(unclear.seen.length, 0, 'nothing is contacted before the choice is made');
  const chosen = await run(['--claude-code', '--agent', 'claude@two.example.test'], { homeDir });
  assert.equal(chosen.exitCode, 0, chosen.output);
  assert.ok(chosen.seen[0]!.url.startsWith('https://two.example.test/'));

  // Naming an agent that is not saved sets it up, and never starts another one instead.
  const wrong = await run(['--claude-code', '--agent', 'claude@three.example.test'], { homeDir, answers: [code(), code({ kind: 'codex' }), null] });
  assert.equal(wrong.exitCode, 2);
  assert.match(wrong.output, /This code is for claude@one\.example\.test, not claude@three\.example\.test/);
  assert.match(wrong.output, /Start it with --codex/);
  assert.equal(wrong.seen.length, 0);

  assert.equal((await run(['--forget', 'claude'], { homeDir })).exitCode, 1, 'an unclear name removes nothing');
  assert.equal(savedFiles(homeDir).length, 3);
  const forgotten = await run(['--forget', '@claude@two.example.test'], { homeDir });
  assert.equal(forgotten.exitCode, 0, forgotten.output);
  assert.deepEqual(savedFiles(homeDir), ['chatgpt@one.example.test.json', 'claude@one.example.test.json']);
  forgetAgent(homeDir, matchSavedAgents(listSavedAgents(homeDir), 'chatgpt')[0]!);
  assert.deepEqual(savedFiles(homeDir), ['claude@one.example.test.json']);
});

test('a code that was replaced in Deft is asked for again and only an accepted one is saved', async (t) => {
  const homeDir = home(t);
  const newKey = `deft_ch_${'n'.repeat(43)}`;
  const refused = await run(['--claude-code'], { homeDir, answers: [code()], accepts: newKey });
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(savedFiles(homeDir), [], 'a code Deft refused is not kept');

  saveAgent(homeDir, readSetupCode(code()));
  const renewed = await run(['--claude-code'], { homeDir, answers: [code({ channel_token: newKey })], accepts: newKey });
  assert.equal(renewed.exitCode, 0, renewed.output);
  assert.match(renewed.output, /does not accept this setup code for Claude any more/);
  assert.equal(renewed.output.includes(newKey), false);
  assert.equal(listSavedAgents(homeDir)[0]!.channelToken, newKey);
});

test('settings in the environment win over a saved agent and are never mixed with one', async (t) => {
  const homeDir = home(t);
  saveAgent(homeDir, readSetupCode(code()));
  const envKey = `deft_ch_${'e'.repeat(43)}`;
  const env = { DEFT_CHANNEL_URL: 'https://env.example.test/api/agent-channel/v1', DEFT_CHANNEL_TOKEN: envKey };
  const automated = await run(['--claude-code'], { homeDir, env, accepts: envKey, terminal: false });
  assert.equal(automated.exitCode, 0, automated.output);
  assert.ok(automated.seen.every((request) => request.url.startsWith('https://env.example.test/') && request.key === envKey));

  const half = await run(['--claude-code'], { homeDir, env: { DEFT_CHANNEL_URL: 'https://env.example.test/api/agent-channel/v1' } });
  assert.equal(half.exitCode, 2);
  assert.equal(half.seen.length, 0, 'a saved key never goes to an address from the environment');
  // --echo answers as the agent to everyone, so it never picks up a saved agent by itself.
  assert.equal((await run(['--echo'], { homeDir })).exitCode, 2);
});

test('with no terminal to ask in, or an option it does not know, it says so and repeats nothing it was given', async (t) => {
  const homeDir = home(t);
  const quiet = await run(['--claude-code'], { homeDir, terminal: false });
  assert.equal(quiet.exitCode, 2);
  assert.match(quiet.output, /Run the command in a terminal window/);
  // A code pasted into the command itself: refused, and not echoed (run() checks that).
  assert.equal((await run(['--claude-code', code()], { homeDir })).exitCode, 2);
  assert.equal((await run(['--claude-code', '--unknown'], { homeDir })).exitCode, 2);
  assert.equal(redactSecrets(`x ${code()} y`), 'x [REDACTED] y');
  // A file someone damaged is not offered, and does not stop the program.
  saveAgent(homeDir, readSetupCode(code()));
  writeFileSync(path.join(homeDir, '.deft', 'agents', 'claude@one.example.test.json'), '{"channel_token":');
  assert.deepEqual(listSavedAgents(homeDir), []);
});

test('what is pasted at the question is never written back to the terminal', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const shown: string[] = [];
  output.on('data', (chunk) => shown.push(String(chunk)));
  const answer = askHidden('Code: ', input, output);
  input.write(code().slice(0, 40));
  input.write(`${code().slice(40)}\r`);
  assert.equal(await answer, code());
  assert.equal(shown.join(''), 'Code: \n');

  const stopped = new PassThrough();
  const cancelled = askHidden('Code: ', stopped, new PassThrough());
  stopped.write('\u0003');
  assert.equal(await cancelled, null);
});

test('the saved file holds the settings and nothing else', async (t) => {
  const homeDir = home(t);
  saveAgent(homeDir, readSetupCode(code({ extra: 'x' })));
  const file = path.join(homeDir, '.deft', 'agents', 'claude@one.example.test.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), settings());
  assert.deepEqual(savedFiles(homeDir), ['claude@one.example.test.json'], 'no draft is left behind');
});
