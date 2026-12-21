/**
 * What a run may reach on the owner's computer. Without a chosen folder it is
 * only the Deft tools: threads, documents and tasks can hold hostile text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createPersonalCliHandler, type AgentChannelEvent, type PersonalCliRunnerOptions, type SpawnLike,
} from '../../../packages/agent-bridge/src/index.js';

const event: AgentChannelEvent = {
  id: 'event-1', kind: 'message.created', status: 'delivered', space_id: 'space-1', actor_user_id: 'owner', payload: { content: 'hello' },
};

/** Runs the handler with a real process that prints ok, and records how it was started. */
async function run(options: Partial<PersonalCliRunnerOptions>, code = 'console.log("ok")') {
  let args: string[] = [];
  let cwd = '';
  let filesAtStart: string[] = [];
  let mcpConfig: { mcpServers: { deft: { headers: Record<string, string> } } } | null = null;
  const spawnImpl = ((_command, started, spawnOptions) => {
    args = [...started];
    cwd = String(spawnOptions.cwd);
    filesAtStart = readdirSync(cwd);
    const config = args[args.indexOf('--mcp-config') + 1];
    mcpConfig = args.includes('--mcp-config') ? JSON.parse(readFileSync(config!, 'utf8')) : null;
    return spawn(process.execPath, ['-e', code], spawnOptions);
  }) as SpawnLike;
  const result = await createPersonalCliHandler({
    kind: 'claude-code', ownerUserId: 'owner', platform: 'linux', mcpUrl: 'https://deft.example.test/api/mcp/v1', mcpToken: 'deft_mcp_key', spawnImpl, ...options,
  })(event, { signal: new AbortController().signal, runtimeRequestKey: 'request', reportProgress: async () => {} });
  const after = (flag: string) => args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []));
  return { result, args, cwd, filesAtStart, after, mcpConfig };
}

test('without a folder, Claude Code starts in an empty one with only the Deft tools', async () => {
  const { args, after, cwd, filesAtStart, result } = await run({ claudePermissionMode: 'acceptEdits' });
  assert.equal(result?.replyContent, 'ok');
  assert.deepEqual(after('--tools'), [''], 'no built-in tool at all');
  assert.deepEqual(after('--allowedTools'), ['mcp__deft__*']);
  assert.deepEqual(after('--setting-sources'), ['']);
  for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome']) assert.ok(args.includes(flag), flag);
  assert.deepEqual(filesAtStart, []);
  assert.notEqual(cwd, process.cwd());
  assert.ok(!existsSync(cwd), 'removed after the run');
});

test('without a folder, Codex cannot run commands, read files or load what its owner installed', async () => {
  const { args, after, cwd, filesAtStart } = await run({ kind: 'codex', codexSandbox: 'workspace-write' });
  for (const feature of ['shell_tool', 'unified_exec', 'view_image', 'hooks', 'plugins', 'apps', 'browser_use', 'computer_use']) {
    assert.ok(after('--disable').includes(feature), feature);
  }
  assert.ok(args.includes('--ignore-user-config') && args.includes('--ignore-rules'));
  assert.deepEqual(after('--sandbox'), ['read-only'], 'there is no folder to change');
  assert.deepEqual(after('-C'), [cwd]);
  assert.ok(after('-c').includes("mcp_servers.deft.default_tools_approval_mode='approve'"), 'the Deft tools keep working');
  assert.deepEqual(filesAtStart, []);
  assert.ok(!existsSync(cwd));
});

test('each run tells Deft which request its calls are for', async () => {
  const codex = await run({ kind: 'codex' });
  assert.ok(codex.after('-c').includes(`mcp_servers.deft.http_headers.X-Deft-Channel-Event='${event.id}'`));
  const claude = await run({});
  assert.equal(claude.mcpConfig?.mcpServers.deft.headers['X-Deft-Channel-Event'], event.id);
});

test('the limits do not depend on the Deft tools being connected', async () => {
  const { args, after } = await run({ mcpUrl: undefined, mcpToken: undefined });
  assert.deepEqual(after('--tools'), ['']);
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--restricted'));
});

test('a chosen folder adds its files and keeps every other limit', async () => {
  const cwd = tmpdir();
  const reading = await run({ cwd });
  assert.equal(path.resolve(reading.cwd), path.resolve(cwd));
  assert.ok(existsSync(cwd));
  assert.deepEqual(reading.after('--tools'), ['Read,Glob,Grep']);
  assert.ok(reading.args.includes('--restricted') && reading.args.includes('--strict-mcp-config'));
  const changing = await run({ cwd, claudePermissionMode: 'acceptEdits' });
  assert.deepEqual(changing.after('--tools'), ['Read,Glob,Grep,Edit,Write']);
  assert.deepEqual(changing.after('--permission-mode'), ['acceptEdits']);

  const codex = await run({ kind: 'codex', cwd, codexSandbox: 'workspace-write' });
  assert.deepEqual(codex.after('--sandbox'), ['workspace-write']);
  assert.ok(!codex.after('--disable').includes('shell_tool'), 'Codex reads files through its shell');
  assert.ok(codex.after('--disable').includes('hooks') && codex.args.includes('--ignore-user-config'));
  assert.ok(codex.after('-c').includes("shell_environment_policy.inherit='core'"), 'commands do not see keys in the environment');
  assert.ok(!codex.after('-c').some((setting) => setting.startsWith('windows.')));
});

test('on Windows, Codex gets the sandbox that also closes the internet', async () => {
  const windows = { kind: 'codex' as const, platform: 'win32' as const, executable: 'codex.exe' };
  assert.ok((await run({ ...windows, cwd: tmpdir() })).after('-c').includes("windows.sandbox='elevated'"));
});

test('a program too old for these limits is not run without them', async () => {
  const cases: Array<[PersonalCliRunnerOptions['kind'], string, string]> = [
    // What the installed programs print for an option they do not have.
    ['claude-code', "error: unknown option '--restricted'", 'Claude Code'],
    ['codex', "error: unexpected argument '--ignore-rules' found", 'Codex'],
    ['codex', 'Error: Unknown feature flag: view_image', 'Codex'],
    ['codex', 'Error: unknown configuration field `agents.enabled` for -c/--config.', 'Codex'],
  ];
  for (const [kind, text, program] of cases) {
    const { result } = await run({ kind }, `process.stderr.write(${JSON.stringify(text)}, () => process.exit(1))`);
    assert.equal(result?.outcome, 'failed');
    assert.equal(result?.replyContent,
      `I could not finish this: ${program} is too old on the computer I run on. Update it there, then mention me again.`);
  }
});
