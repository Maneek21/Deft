import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bridgeFileName, packBridge, releaseVersion } from '../../scripts/agent-bridge/build.mjs';
import { agentSetupCode, agentStartCommand, ownAgentKind, type OwnAgent } from '../lib/agent-bridge-setup';
import { agentAddress, readSetupCode } from '../../../../packages/agent-bridge/src/setup';

/** The file a workspace serves for @claude and @codex, the command that runs it, and the code it asks for. */
const claude: OwnAgent = {
  kind: 'claude_code', name: 'Clàude ✦', slug: 'claude',
  mcpUrl: 'https://deft.example.test/api/mcp/v1', channelUrl: 'https://deft.example.test/api/agent-channel/v1',
};
const keys = { mcp: `deft_${'0f'.repeat(32)}`, channel: `deft_ch_${'k'.repeat(43)}` };

test('the code the screens make is the code the program reads', () => {
  const code = agentSetupCode(claude, keys);
  assert.match(code, /^deft_setup_[A-Za-z0-9_-]+$/, 'one line, with nothing a terminal could change');
  assert.deepEqual(readSetupCode(code), {
    name: 'Clàude ✦', agent: 'claude', kind: 'claude-code', workspace: 'deft.example.test',
    channelUrl: claude.channelUrl, channelToken: keys.channel, mcpUrl: claude.mcpUrl, mcpToken: keys.mcp,
  });
  assert.equal(readSetupCode(agentSetupCode({ ...claude, kind: 'codex', slug: 'chatgpt' }, keys)).kind, 'codex');
});

test('the command is the served file, the agent by name, and never a key', () => {
  const file = 'deft-agent-bridge-1.2.3.tgz';
  assert.equal(
    agentStartCommand(claude, 'https://deft.example.test', false, file),
    'npx -y https://deft.example.test/downloads/deft-agent-bridge-1.2.3.tgz --claude-code --agent claude@deft.example.test',
  );
  const local = { ...claude, kind: 'codex' as const, slug: 'chatgpt', channelUrl: 'http://localhost:3001/api/agent-channel/v1', mcpUrl: 'http://localhost:3001/api/mcp/v1' };
  const command = agentStartCommand(local, 'http://localhost:3000', true, file);
  assert.equal(command, 'npx.cmd -y http://localhost:3000/downloads/deft-agent-bridge-1.2.3.tgz --codex --agent chatgpt@localhost:3001');
  assert.ok(command.endsWith(`--agent ${agentAddress(readSetupCode(agentSetupCode(local, keys)))}`), 'the program knows the agent by the same name');
  assert.deepEqual(['claude_code', 'codex', 'custom_mcp', 'hermes', null].map(ownAgentKind), ['claude_code', 'codex', null, null, null]);
});

test('the download is one file for this release, the same every time, and holds only the program', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'deft-downloads-'));
  try {
    writeFileSync(path.join(folder, 'deft-agent-bridge-0.0.1.tgz'), 'an earlier release');
    writeFileSync(path.join(folder, 'other.txt'), 'kept');
    const file = packBridge(folder, 'v1.2.3/rc 1');
    assert.equal(path.basename(file), 'deft-agent-bridge-v1.2.3-rc-1.tgz');
    assert.deepEqual(readdirSync(folder).sort(), ['deft-agent-bridge-v1.2.3-rc-1.tgz', 'other.txt']);
    const bytes = readFileSync(file);
    assert.ok(readFileSync(packBridge(folder, 'v1.2.3/rc 1')).equals(bytes), 'the same source packs to the same bytes');
    assert.ok(bytes.length < 200_000);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  assert.equal(releaseVersion({ DEFT_RELEASE_VERSION: ' 9.9.9 ' }), '9.9.9');
  const source = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')).version;
  assert.equal(releaseVersion({ DEFT_RELEASE_VERSION: '' }), source, 'an image built without a release still gets a named file');
  assert.equal(bridgeFileName(source), `deft-agent-bridge-${source}.tgz`);
});

test('npx runs the served file by its address and hands it the options', { timeout: 120_000 }, async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'deft-npx-'));
  const file = packBridge(path.join(folder, 'downloads'), '1.2.3');
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(String(request.url));
    if (request.url !== `/downloads/${path.basename(file)}`) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = server.address() as AddressInfo;
    const windows = process.platform === 'win32';
    const command = agentStartCommand({ ...claude, slug: 'nobody' }, `http://127.0.0.1:${port}`, windows, path.basename(file));
    const child = spawn(command, {
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: folder, USERPROFILE: folder, npm_config_cache: path.join(folder, 'cache'), npm_config_update_notifier: 'false', DEFT_CHANNEL_URL: '', DEFT_CHANNEL_TOKEN: '' },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += String(chunk); });
    const exitCode = await new Promise((resolve) => { child.once('close', resolve); });
    assert.match(output, /Run the command in a terminal window, so it can ask for your setup code/);
    assert.equal(exitCode, 2, output);
    assert.ok(asked.length > 0 && asked.every((url) => url === `/downloads/${path.basename(file)}`), 'nothing else is fetched from the workspace');
  } finally {
    server.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
