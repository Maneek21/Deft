import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import type { PersonalCliKind } from './runners.js';

/**
 * How a person's own agent gets its settings without typing them.
 *
 * The workspace's screens make a setup code: `deft_setup_` and then the settings as base64url JSON, on one line.
 * It holds the agent's keys, so it is as secret as they are: it is asked for with hidden input, never taken as an
 * argument, and never printed. Once Deft has accepted it, the settings are kept for this user in
 * `~/.deft/agents/<agent>@<workspace>.json`: one file for each agent of each workspace, so none replaces another.
 */
export const SETUP_CODE_PREFIX = 'deft_setup_';

const CHANNEL_PATH = '/api/agent-channel/v1';
const MCP_PATH = '/api/mcp/v1';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface SavedAgent {
  /** The agent's name in Deft, for messages only. */
  name: string;
  /** Its short name in the workspace, as people mention it. */
  agent: string;
  kind: PersonalCliKind;
  /** The workspace's address without `https://`. */
  workspace: string;
  channelUrl: string;
  channelToken: string;
  mcpUrl: string;
  mcpToken: string;
}

/** A problem to tell the person in plain words. The message never holds any part of a code or key. */
export class SetupError extends Error {}

const NOT_A_CODE = 'That is not a setup code. Copy it again from the agent\'s Developer page in Deft.';

/** The address before `suffix`, when `value` is one a key may be sent to. */
function workspaceBase(value: unknown, suffix: string): string {
  let url: URL;
  try {
    url = new URL(typeof value === 'string' ? value : '');
  } catch {
    throw new SetupError(NOT_A_CODE);
  }
  if (url.username || url.password || url.search || url.hash || !url.pathname.endsWith(suffix)) throw new SetupError(NOT_A_CODE);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new SetupError('This workspace does not use a secure address. Its address must start with https://.');
  }
  return `${url.origin}${url.pathname.slice(0, -suffix.length)}`;
}

function readKey(value: unknown, shape: RegExp): string {
  if (typeof value !== 'string' || !shape.test(value)) throw new SetupError(NOT_A_CODE);
  return value;
}

/** Checks settings from a code or a saved file; the two addresses must be the expected ones of one workspace. */
function readSettings(settings: Record<string, unknown>): SavedAgent {
  const base = workspaceBase(settings.channel_url, CHANNEL_PATH);
  if (workspaceBase(settings.mcp_url, MCP_PATH) !== base) throw new SetupError(NOT_A_CODE);
  const agent = readKey(settings.agent, /^[a-z0-9][a-z0-9_-]{0,199}$/);
  if (settings.kind !== 'claude-code' && settings.kind !== 'codex') throw new SetupError(NOT_A_CODE);
  // Shown in the terminal: no control characters.
  const name = typeof settings.name === 'string' ? settings.name.replace(/\p{C}+/gu, ' ').trim().slice(0, 100) : '';
  return {
    name: name || agent,
    agent,
    kind: settings.kind,
    workspace: base.replace(/^https?:\/\//, ''),
    channelUrl: `${base}${CHANNEL_PATH}`,
    channelToken: readKey(settings.channel_token, /^deft_ch_[A-Za-z0-9_-]{16,}$/),
    mcpUrl: `${base}${MCP_PATH}`,
    mcpToken: readKey(settings.mcp_token, /^deft_[A-Za-z0-9_-]{16,}$/),
  };
}

function parseSettings(json: string): SavedAgent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new SetupError(NOT_A_CODE);
  }
  if (parsed === null || typeof parsed !== 'object') throw new SetupError(NOT_A_CODE);
  return readSettings(parsed as Record<string, unknown>);
}

export function readSetupCode(code: string): SavedAgent {
  const body = code.trim();
  if (!/^deft_setup_[A-Za-z0-9_-]+$/.test(body)) throw new SetupError(NOT_A_CODE);
  return parseSettings(Buffer.from(body.slice(SETUP_CODE_PREFIX.length), 'base64url').toString('utf8'));
}

/** How a saved agent is told apart from every other: `claude@deft.example.com`. */
export function agentAddress(saved: Pick<SavedAgent, 'agent' | 'workspace'>): string {
  return `${saved.agent}@${saved.workspace}`;
}

function savedAgentFile(homeDir: string, saved: SavedAgent): string {
  return path.join(homeDir, '.deft', 'agents', `${agentAddress(saved).replace(/[^A-Za-z0-9@._-]+/g, '_')}.json`);
}

/** Readable by this user only: by file mode on Mac and Linux, by the user's own profile folder on Windows. */
export function saveAgent(homeDir: string, saved: SavedAgent): void {
  const file = savedAgentFile(homeDir, saved);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(draft, `${JSON.stringify({
      name: saved.name,
      agent: saved.agent,
      kind: saved.kind,
      channel_url: saved.channelUrl,
      channel_token: saved.channelToken,
      mcp_url: saved.mcpUrl,
      mcp_token: saved.mcpToken,
    }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(draft, 0o600);
    renameSync(draft, file);
  } finally {
    rmSync(draft, { force: true });
  }
}

/** Every agent saved on this computer. A file that no longer reads as one is left alone and not offered. */
export function listSavedAgents(homeDir: string): SavedAgent[] {
  const folder = path.join(homeDir, '.deft', 'agents');
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      return [parseSettings(readFileSync(path.join(folder, name), 'utf8'))];
    } catch {
      return [];
    }
  });
}

/** Saved agents called `wanted`: `claude`, `@claude`, its full name, or `claude@workspace` for exactly one. */
export function matchSavedAgents(agents: readonly SavedAgent[], wanted: string): SavedAgent[] {
  const name = wanted.trim().replace(/^@/, '').toLowerCase();
  return agents.filter((saved) => (
    [saved.agent, saved.name.toLowerCase(), agentAddress(saved).toLowerCase()].includes(name)
  ));
}

export function forgetAgent(homeDir: string, saved: SavedAgent): void {
  rmSync(savedAgentFile(homeDir, saved), { force: true });
}

/** Asks for one line in a terminal without showing what is typed or pasted. Null when the person stops with Ctrl+C. */
export function askHidden(
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<string | null> {
  output.write(question);
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input, output: nowhere, terminal: true, historySize: 0 });
  return new Promise((resolve) => {
    let answer: string | null = null;
    reader.once('line', (line) => {
      answer = line;
      reader.close();
    });
    reader.once('SIGINT', () => reader.close());
    reader.once('close', () => {
      output.write('\n');
      resolve(answer);
    });
  });
}
