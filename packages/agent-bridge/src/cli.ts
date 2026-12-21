#!/usr/bin/env node
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  DeftAgentBridgeClient,
  DeftAgentBridgeError,
  redactMultipleSecrets,
  type AgentChannelEvent,
  type ConnectResponse,
  type FetchLike,
} from './client.js';
import {
  createPersonalCliHandler,
  DEFAULT_CLI_TIMEOUT_MS,
  type ClaudePermissionMode,
  type CodexSandboxMode,
  type PersonalCliKind,
  type SpawnLike,
} from './runners.js';
import {
  SetupError,
  agentAddress,
  askHidden,
  forgetAgent,
  listSavedAgents,
  matchSavedAgents,
  readSetupCode,
  saveAgent,
  type SavedAgent,
} from './setup.js';
import { DeftAgentBridgeWorker } from './worker.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetchImpl?: FetchLike;
  spawnImpl?: SpawnLike;
  signal?: AbortSignal;
  /** Asks for one line without showing it; null when the person stops. Absent when there is no terminal to ask in. */
  askSecret?: (question: string) => Promise<string | null>;
  /** Where saved agents are kept (default: this user's home folder). */
  homeDir?: string;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function extractEchoContent(event: AgentChannelEvent): string {
  if (event.kind === 'certification.challenge' && typeof event.payload?.nonce === 'string') {
    return `Echo verification probe: ${event.payload.nonce}`;
  }
  const candidates = [
    event.payload?.content,
    event.payload?.text,
    event.payload?.message,
    event.payload?.prompt,
    event.payload?.title,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return `Echo: ${candidate.trim()}`;
    }
  }
  return `Echo: received ${event.kind} (${event.id})`;
}

const USAGE = [
  'Usage: deft-agent-bridge --claude-code | --codex  [--agent <name>] [--folder <path>]',
  '       deft-agent-bridge --forget <name>',
  '       deft-agent-bridge --probe | --echo',
  '',
  'Your own agent:',
  '  --claude-code    Answer your mentions in Deft with your signed-in Claude Code.',
  '  --codex          Answer your mentions in Deft with your signed-in Codex.',
  '  --agent <name>   Start this agent, such as claude or claude@deft.example.com. If it is not saved here yet, set it up.',
  '  --folder <path>  Let it work with the files in this folder. Without it, it has only the Deft tools.',
  '  --forget <name>  Remove a saved agent and its keys from this computer.',
  '',
  'The first time, it asks for the setup code from the agent\'s page in Deft and saves it for you in ~/.deft/agents.',
  '',
  'For developers (these two need the environment variables below):',
  '  --probe          Poll for a certification.challenge event only (safe on live employees), ack it, and reply with its nonce.',
  '  --echo           Run a reference verification worker that echoes incoming chat, task, and document-comment events (for test employees only).',
  '',
  'Environment variables, used instead of a saved agent when set:',
  '  DEFT_CHANNEL_URL    Base URL of the Deft Agent Channel v2 (path /api/agent-channel/v1)',
  '  DEFT_CHANNEL_TOKEN  Channel bearer token (never logged)',
  '',
  'Optional environment variables:',
  '  DEFT_WORKER_ID                Stable worker identifier',
  '  DEFT_LEASE_MS                 Claim lease duration in ms (default: 120000)',
  '  DEFT_POLL_INTERVAL_MS         Idle poll interval in ms (default: 1000)',
  '  DEFT_PROBE_TIMEOUT_MS         Probe timeout in ms (default: 15000)',
  '  DEFT_MCP_URL                  Optional employee MCP URL for CLI tool access',
  '  DEFT_MCP_TOKEN                Optional employee MCP bearer token (never logged or passed in argv)',
  '  DEFT_OWNER_USER_ID            Owner user id override when server /connect omits owner_user_id',
  '  DEFT_CLI_MODEL                Optional model override for --claude-code / --codex',
  '  DEFT_CLI_CWD                  The same as --folder',
  '  DEFT_CLI_TIMEOUT_MS           Per-event CLI timeout in ms (default: 180000)',
  '  DEFT_CLAUDE_BIN               Optional explicit path to the Claude Code executable',
  '  DEFT_CLAUDE_PERMISSION_MODE   default | plan | acceptEdits (default: default); acceptEdits may change files in --folder',
  '  DEFT_CLAUDE_ALLOWED_TOOLS     MCP tool allowlist for Claude Code (default: mcp__deft__*)',
  '  DEFT_CODEX_BIN                Optional explicit path to the Codex executable',
  '  DEFT_CODEX_SANDBOX            read-only | workspace-write (default: read-only); workspace-write may change files in --folder',
].join('\n');

/** The four settings a run uses, from the environment or from a saved agent. */
interface Connection {
  channelUrl: string;
  channelToken: string;
  mcpUrl?: string;
  mcpToken?: string;
  saved?: SavedAgent;
}

function connectionOf(saved: SavedAgent): Connection {
  const { channelUrl, channelToken, mcpUrl, mcpToken } = saved;
  return { channelUrl, channelToken, mcpUrl, mcpToken, saved };
}

function readArguments(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      options: {
        help: { type: 'boolean', short: 'h' },
        probe: { type: 'boolean' },
        echo: { type: 'boolean' },
        'claude-code': { type: 'boolean' },
        codex: { type: 'boolean' },
        agent: { type: 'string' },
        folder: { type: 'string' },
        forget: { type: 'string' },
      },
    }).values;
  } catch {
    // Its message would repeat what was typed, which could be a pasted code.
    return null;
  }
}

/** One line at the start, so nobody has to guess what a message from Deft can reach on this computer. */
function describeReach(kind: PersonalCliKind, folder: string | undefined, mayChange: boolean): string {
  if (!folder) return 'It has only the Deft tools: it cannot open files on this computer or run commands.';
  const files = `It can read ${mayChange ? 'and change ' : ''}the files in ${path.resolve(folder)}`;
  if (kind === 'claude-code') return `${files}, and no other files.`;
  return `${files}. Warning: Codex also runs commands and can read your other files, so a message in Deft could make it show them.`;
}

const listAgents = (agents: readonly SavedAgent[]) => agents.map((saved) => `  ${agentAddress(saved)}`).join('\n');

/** Asks for a setup code until it is one for this command. Null when the person stops or there is no terminal. */
async function askForAgent(
  kind: PersonalCliKind,
  wanted: string | undefined,
  askSecret: CliIo['askSecret'],
  say: (line: string) => void,
): Promise<SavedAgent | null> {
  if (!askSecret) {
    say('This agent is not set up here yet. Run the command in a terminal window, so it can ask for your setup code.');
    return null;
  }
  for (;;) {
    const code = await askSecret('Paste the setup code from Deft and press Enter (it stays hidden): ');
    if (code === null) return null;
    try {
      const agent = readSetupCode(code);
      if (agent.kind !== kind) throw new SetupError(`This code is for ${agent.name}. Start it with --${agent.kind}.`);
      if (wanted && matchSavedAgents([agent], wanted).length === 0) {
        throw new SetupError(`This code is for ${agentAddress(agent)}, not ${wanted}.`);
      }
      return agent;
    } catch (error) {
      if (!(error instanceof SetupError)) throw error;
      say(error.message);
    }
  }
}

export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    askSecret: process.stdin.isTTY ? (question) => askHidden(question) : undefined,
  },
): Promise<number> {
  const secrets = [env.DEFT_CHANNEL_TOKEN?.trim(), env.DEFT_MCP_TOKEN?.trim()];
  const safeStdout = (line: string) => io.stdout(redactMultipleSecrets(line, secrets));
  const safeStderr = (line: string) => io.stderr(redactMultipleSecrets(line, secrets));

  const args = readArguments(argv);
  const isProbe = args?.probe === true;
  const cliKind: PersonalCliKind | null = args?.['claude-code'] ? 'claude-code' : args?.codex ? 'codex' : null;
  const selectedModes = [args?.probe, args?.echo, args?.['claude-code'], args?.codex].filter(Boolean).length;
  const homeDir = io.homeDir ?? homedir();

  if (args?.forget !== undefined && selectedModes === 0) {
    const saved = listSavedAgents(homeDir);
    const found = matchSavedAgents(saved, args.forget);
    if (found.length !== 1) {
      safeStderr(found.length > 1 ? 'More than one saved agent has that name. Use the full one:' : 'No saved agent has that name.');
      if (saved.length > 0) safeStderr(listAgents(found.length > 1 ? found : saved));
      return 1;
    }
    forgetAgent(homeDir, found[0]!);
    safeStdout(`${agentAddress(found[0]!)} is removed from this computer.`);
    return 0;
  }

  if (!args || args.help || args.forget !== undefined || selectedModes !== 1) {
    (args?.help ? safeStdout : safeStderr)(USAGE);
    return args?.help ? 0 : 2;
  }

  const folder = (args.folder ?? env.DEFT_CLI_CWD)?.trim() || undefined;
  if (cliKind && folder && !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    safeStderr(`There is no folder at ${folder}.`);
    return 2;
  }

  let connection: Connection;
  let isNewAgent = false;
  const envUrl = env.DEFT_CHANNEL_URL?.trim();
  const envToken = env.DEFT_CHANNEL_TOKEN?.trim();
  if (envUrl || envToken || !cliKind) {
    // The environment is used whole or not at all: a saved key must never go to an address set there.
    if (!envUrl || !envToken) {
      safeStderr('Error: DEFT_CHANNEL_URL and DEFT_CHANNEL_TOKEN environment variables are required.');
      return 2;
    }
    if (cliKind && args.agent) safeStderr('Using the DEFT_ settings from your environment, not a saved agent.');
    connection = {
      channelUrl: envUrl,
      channelToken: envToken,
      mcpUrl: env.DEFT_MCP_URL?.trim() || undefined,
      mcpToken: env.DEFT_MCP_TOKEN?.trim() || undefined,
    };
  } else {
    const ofKind = listSavedAgents(homeDir).filter((saved) => saved.kind === cliKind);
    const found = args.agent ? matchSavedAgents(ofKind, args.agent) : ofKind;
    if (found.length > 1) {
      safeStderr(`More than one agent is saved here. Choose one with --agent:\n${listAgents(found)}`);
      return 2;
    }
    const chosen = found[0] ?? await askForAgent(cliKind, args.agent, io.askSecret, safeStderr);
    if (!chosen) return 2;
    isNewAgent = found.length === 0;
    connection = connectionOf(chosen);
  }
  secrets.push(connection.channelToken, connection.mcpToken);

  const leaseMs = parsePositiveInt(env.DEFT_LEASE_MS, AGENT_CHANNEL_DEFAULT_LEASE_MS);
  const pollIntervalMs = parsePositiveInt(env.DEFT_POLL_INTERVAL_MS, 1_000);
  const probeTimeoutMs = parsePositiveInt(env.DEFT_PROBE_TIMEOUT_MS, 15_000);
  const cliTimeoutMs = parsePositiveInt(env.DEFT_CLI_TIMEOUT_MS, DEFAULT_CLI_TIMEOUT_MS);

  const clientFor = ({ channelUrl, channelToken }: Connection) => new DeftAgentBridgeClient({
    channelUrl,
    channelToken,
    workerId: env.DEFT_WORKER_ID,
    fetchImpl: io.fetchImpl,
  });
  let client = clientFor(connection);

  if (isProbe) {
    try {
      const result = await client.runPrivateProbe({
        timeoutMs: probeTimeoutMs,
        pollIntervalMs: Math.min(pollIntervalMs, 250),
        leaseMs,
        signal: io.signal,
      });
      safeStdout(JSON.stringify(result));
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      safeStderr(`Probe failed: ${message}`);
      return 1;
    }
  }

  let connectedOwnerUserId: string | null = env.DEFT_OWNER_USER_ID?.trim() || null;
  let connectedIdentity: { name?: string | null; slug?: string | null } = {};

  if (cliKind) {
    try {
      let connected: ConnectResponse | null = null;
      while (!connected) {
        try {
          connected = await client.connect({ signal: io.signal });
        } catch (error) {
          if (!connection.saved || !(error instanceof DeftAgentBridgeError) || error.status !== 401) throw error;
          safeStderr(`Deft does not accept this setup code for ${connection.saved.name} any more. Make a new one on its Developer page in Deft.`);
          const renewed = await askForAgent(cliKind, agentAddress(connection.saved), io.askSecret, safeStderr);
          if (!renewed) return 1;
          isNewAgent = true;
          connection = connectionOf(renewed);
          secrets.push(connection.channelToken, connection.mcpToken);
          client = clientFor(connection);
        }
      }
      if (connection.saved && isNewAgent) {
        try {
          saveAgent(homeDir, connection.saved);
          safeStdout('Saved on this computer. Next time, the same command starts without asking.');
        } catch {
          safeStderr('This could not be saved in your home folder, so next time it asks for the code again.');
        }
      }
      const serverOwnerUserId = connected.employee?.owner_user_id?.trim() || null;
      const envOwnerOverride = env.DEFT_OWNER_USER_ID?.trim() || null;
      if (serverOwnerUserId) {
        if (envOwnerOverride && envOwnerOverride !== serverOwnerUserId) {
          safeStderr(
            'Warning: server /connect owner_user_id differs from DEFT_OWNER_USER_ID; using server owner_user_id.',
          );
        }
        connectedOwnerUserId = serverOwnerUserId;
      }
      connectedIdentity = {
        slug: connected.employee?.slug ?? null,
      };
      const preset = connected.employee?.access_preset;
      const allowedCount = connected.employee?.allowed_user_count ?? 0;
      if ((preset && preset !== 'private') || allowedCount > 0) {
        safeStderr(
          'Warning: Personal CLI mode enforces owner-only triggers locally; set Access to Private (owner only) in Deft to avoid non-owner mentions hitting your queue.',
        );
      }
      if (!connectedOwnerUserId) {
        safeStderr(
          'Warning: server /connect did not include owner_user_id and DEFT_OWNER_USER_ID is unset; personal CLI runner will fail closed on non-certification events.',
        );
      }
      if (Boolean(connection.mcpUrl) !== Boolean(connection.mcpToken)) {
        safeStderr(
          'Warning: both DEFT_MCP_URL and DEFT_MCP_TOKEN are required to attach Deft MCP tools; proceeding without MCP server config.',
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      safeStderr(`Failed to connect to Deft Agent Channel: ${message}`);
      return 1;
    }
  }

  let handler;
  if (cliKind) {
    try {
      handler = createPersonalCliHandler({
        kind: cliKind,
        ownerUserId: connectedOwnerUserId,
        ownerOnly: true,
        getOwnerUserId: () => connectedOwnerUserId,
        getEmployeeIdentity: () => connectedIdentity,
        executable: cliKind === 'claude-code' ? env.DEFT_CLAUDE_BIN : env.DEFT_CODEX_BIN,
        model: env.DEFT_CLI_MODEL,
        cwd: folder,
        timeoutMs: cliTimeoutMs,
        mcpUrl: connection.mcpUrl,
        mcpToken: connection.mcpToken,
        channelToken: connection.channelToken,
        codexSandbox: env.DEFT_CODEX_SANDBOX as CodexSandboxMode | undefined,
        claudePermissionMode: env.DEFT_CLAUDE_PERMISSION_MODE as ClaudePermissionMode | undefined,
        claudeAllowedTools: env.DEFT_CLAUDE_ALLOWED_TOOLS,
        env,
        spawnImpl: io.spawnImpl,
        onNotice: (line) => safeStderr(`[deft-agent-bridge] ${line}`),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      safeStderr(`Configuration error: ${message}`);
      return 2;
    }
  } else {
    handler = async (event: AgentChannelEvent, ctx: { signal: AbortSignal }) => {
      if (ctx.signal.aborted) return;
      const hasChatTarget = typeof event.space_id === 'string' && event.space_id.trim().length > 0;
      const hasInPlaceTarget =
        (event.source_kind === 'task' || event.source_kind === 'document_comment')
        && typeof event.source_id === 'string'
        && event.source_id.trim().length > 0;
      if (!hasChatTarget && !hasInPlaceTarget) {
        return {
          skipReply: true,
          outcome: 'completed' as const,
          detail: `Acknowledged targetless event ${event.kind} (${event.id})`,
        };
      }
      return {
        replyContent: extractEchoContent(event),
        outcome: 'completed' as const,
        summary: `Echoed ${event.kind}`,
      };
    };
  }

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs,
    pollIntervalMs,
    handler,
    onError: (error, context) => {
      const message = error instanceof Error ? error.message : String(error);
      safeStderr(`[deft-agent-bridge] ${context.phase}${context.eventId ? ` (${context.eventId})` : ''}: ${message}`);
    },
  });

  const handleShutdown = () => {
    void worker.stop();
  };
  process.once('SIGINT', handleShutdown);
  process.once('SIGTERM', handleShutdown);
  if (process.platform !== 'win32') {
    process.once('SIGHUP', handleShutdown);
  }
  if (io.signal) {
    if (io.signal.aborted) {
      handleShutdown();
    } else {
      io.signal.addEventListener('abort', handleShutdown, { once: true });
    }
  }

  const mayChange = cliKind === 'codex'
    ? env.DEFT_CODEX_SANDBOX?.trim() === 'workspace-write'
    : env.DEFT_CLAUDE_PERMISSION_MODE?.trim() === 'acceptEdits';
  safeStdout(cliKind
    ? `${connection.saved?.name ?? 'Your agent'} is running. Mention ${connectedIdentity.slug ? `@${connectedIdentity.slug}` : 'it'} in Deft and it answers from this computer.\n${describeReach(cliKind, folder, mayChange)}\nKeep this window open. To stop, close it or press Ctrl+C.`
    : `Starting @deft/agent-bridge echo worker (${client.workerId}) against ${client.channelUrl}`);
  try {
    await worker.start();
    if (!worker.isReconnectRequired) return 0;
    safeStderr('Deft stopped accepting this agent\'s keys. Start it again with a new setup code from its Developer page in Deft.');
    return 1;
  } finally {
    process.removeListener('SIGINT', handleShutdown);
    process.removeListener('SIGTERM', handleShutdown);
    if (process.platform !== 'win32') {
      process.removeListener('SIGHUP', handleShutdown);
    }
    io.signal?.removeEventListener('abort', handleShutdown);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    try {
      return import.meta.url === pathToFileURL(entry).href;
    } catch {
      return false;
    }
  }
}

if (isMainModule()) {
  void runCli(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
