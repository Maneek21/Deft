#!/usr/bin/env node
import { createHmac, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  AGENT_PAUSED,
  AGENT_UNHEALTHY,
  AGENT_REMOVED,
  DeftAgentBridgeClient,
  DeftAgentBridgeError,
  PERSONAL_PROGRAM_CAPABILITY,
  hasErrorCode,
  redactMultipleSecrets,
  type AgentChannelEvent,
  type ConnectResponse,
  type FetchLike,
} from './client.js';
import {
  CODEX_NO_FOLDER,
  checkPersonalProgram,
  createPersonalCliHandler,
  DEFAULT_CLI_TIMEOUT_MS,
  type ClaudePermissionMode,
  type PersonalCliKind,
  type ProgramState,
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
import { DeftAgentBridgeWorker, type DeftAgentBridgeWorkerState } from './worker.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetchImpl?: FetchLike;
  spawnImpl?: SpawnLike;
  signal?: AbortSignal;
  /** Asks for one line without showing it; null when the person stops. Absent when there is no terminal to ask in. */
  askSecret?: (question: string) => Promise<string | null>;
  /** Asks Claude Code or Codex whether it is signed in. Absent: it is not asked. */
  checkProgram?: typeof checkPersonalProgram;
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
  'Usage: deft-agent-bridge --claude-code [--agent <name>] [--folder <path>]',
  '       deft-agent-bridge --codex [--agent <name>]',
  '       deft-agent-bridge --forget <name>',
  '       deft-agent-bridge --probe | --echo',
  '',
  'Your own agent:',
  '  --claude-code    Answer your mentions in Deft with your signed-in Claude Code.',
  '  --codex          Answer your mentions in Deft with your signed-in Codex.',
  '  --agent <name>   Start this agent, such as claude or claude@deft.example.com. If it is not saved here yet, set it up.',
  '  --folder <path>  Let Claude Code work with the files in this folder. Without it, it has only the Deft tools.',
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
function describeReach(folder: string | undefined, mayChange: boolean): string {
  if (!folder) return 'It has only the Deft tools: it cannot open files on this computer or run commands.';
  return `It can read ${mayChange ? 'and change ' : ''}the files in ${path.resolve(folder)}, and no other files.`;
}

const PROGRAM = {
  'claude-code': { name: 'Claude Code', signIn: 'claude auth login' },
  codex: { name: 'Codex', signIn: 'codex login' },
} as const;
const PAUSED_LINE = 'This agent is paused in Deft. Leave this window open: it carries on by itself after Resume.';
const OFFLINE_REPORT_TIMEOUT_MS = 2_000;

/** Tells this computer from another one without sending its name: only a holder of the agent's key could check a guess. */
function computerMark(channelToken: string, homeDir: string): string {
  return `deft-bridge-${createHmac('sha256', channelToken).update(`${hostname()}\0${homeDir}`).digest('hex').slice(0, 8)}-`;
}

function placeOf(workerId: unknown, here: string): string {
  if (typeof workerId !== 'string' || !/^deft-bridge-[0-9a-f]{8}-/.test(workerId)) return 'somewhere else';
  return workerId.startsWith(here) ? 'in another window on this computer' : 'on another computer';
}

function sinceText(since: string | null): string {
  const start = new Date(since ?? Number.NaN);
  if (Number.isNaN(start.getTime())) return '';
  const today = start.toDateString() === new Date().toDateString();
  return ` (since ${start.toLocaleString([], today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' })})`;
}

function waitUnlessStopped(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });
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
    checkProgram: checkPersonalProgram,
  },
): Promise<number> {
  const stop = new AbortController();
  const shutDown = () => stop.abort(new Error('Stopped'));
  // Closing the window counts as a stop too: Windows gives a program a few seconds for it.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.once(name, shutDown);
  if (io.signal?.aborted) shutDown();
  io.signal?.addEventListener('abort', shutDown, { once: true });
  try {
    return await runCommand(argv, env, io, stop.signal);
  } finally {
    for (const name of signals) process.removeListener(name, shutDown);
    io.signal?.removeEventListener('abort', shutDown);
  }
}

async function runCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  stopped: AbortSignal,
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
  if (cliKind === 'codex' && folder) {
    safeStderr(CODEX_NO_FOLDER);
    return 2;
  }
  if (cliKind && folder && !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    safeStderr(`There is no folder at ${folder}.`);
    return 2;
  }

  const checkProgram = async (initial = true): Promise<ProgramState> => {
    if (!cliKind || !io.checkProgram) return 'unknown';
    const { name, signIn } = PROGRAM[cliKind];
    const state = await io.checkProgram({
      kind: cliKind,
      executable: cliKind === 'claude-code' ? env.DEFT_CLAUDE_BIN : env.DEFT_CODEX_BIN,
      env,
      spawnImpl: io.spawnImpl,
      signal: stopped,
    });
    if (!initial || stopped.aborted) return state;
    if (state === 'missing') {
      safeStderr(`${name} was not found on this computer. Install it and sign in, then start this again.`);
    }
    if (state === 'signed-out') {
      safeStderr(`${name} is signed out on this computer, so it cannot answer yet. In another window, run: ${signIn}`);
    }
    return state;
  };

  let localState: ProgramState = 'unknown';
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
    localState = await checkProgram();
    if (stopped.aborted) return 0;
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
    // Before it asks for a code: the code is shown once, and nobody should have to paste it for nothing.
    if (found[0] || io.askSecret) localState = await checkProgram();
    if (stopped.aborted) return 0;
    if (!found[0] && localState === 'missing') return 1;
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
    workerId: env.DEFT_WORKER_ID?.trim() || (cliKind ? `${computerMark(channelToken, homeDir)}${randomUUID()}` : undefined),
    capabilities: cliKind ? [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES, PERSONAL_PROGRAM_CAPABILITY] : undefined,
    fetchImpl: io.fetchImpl,
  });
  let client = clientFor(connection);

  if (localState === 'missing') {
    // With a saved connection Deft can explain the problem even after we exit.
    await client.reportStatus({ state: 'offline', programState: 'not_installed',
      signal: AbortSignal.any([stopped, AbortSignal.timeout(OFFLINE_REPORT_TIMEOUT_MS)]) }).catch(() => {});
    return 1;
  }

  if (isProbe) {
    try {
      const result = await client.runPrivateProbe({
        timeoutMs: probeTimeoutMs,
        pollIntervalMs: Math.min(pollIntervalMs, 250),
        leaseMs,
        signal: stopped,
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
  const agentName = () => connection.saved?.name ?? 'Your agent';
  const pausedPollIntervalMs = pollIntervalMs * 10;
  let warnedAboutOlderProgram = false;
  const warnAboutOlderProgram = () => {
    if (warnedAboutOlderProgram) return;
    warnedAboutOlderProgram = true;
    safeStderr('An older copy of this program is still running. Please close the older window.');
  };
  const endRemoved = () => {
    let gone = '';
    if (connection.saved) {
      forgetAgent(homeDir, connection.saved);
      gone = ' Its keys are gone from this computer too.';
    }
    safeStderr(`${agentName()} was removed from Deft, so this has stopped.${gone}`);
    return 1;
  };

  if (cliKind) {
    try {
      let connected: ConnectResponse | null = null;
      let lastRefusal: string | undefined;
      while (!connected) {
        try {
          connected = await client.connect({ signal: stopped, programState: localState === 'signed-out' ? 'signed_out' : 'ready' });
        } catch (error) {
          if (stopped.aborted) {
            safeStdout(`${agentName()} has stopped.`);
            return 0;
          }
          if (hasErrorCode(error, AGENT_REMOVED)) return endRemoved();
          if (hasErrorCode(error, AGENT_PAUSED) || hasErrorCode(error, AGENT_UNHEALTHY)) {
            if (lastRefusal !== error.code) safeStderr(error.code === AGENT_UNHEALTHY ? error.message : PAUSED_LINE);
            lastRefusal = error.code;
            await waitUnlessStopped(pausedPollIntervalMs, stopped);
            continue;
          }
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
      if (connected.older_program_running) warnAboutOlderProgram();
      if (connected.replaced) {
        const { worker_id: other, since } = connected.replaced;
        const place = placeOf(other, computerMark(connection.channelToken, homeDir));
        safeStdout(`${agentName()} was already running ${place}${sinceText(since)}. This window takes over and that one stops.`);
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
        safeStderr(`${agentName()} answers only you: it runs on your own plan. Other people who mention it are told so.`);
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

  const mayChange = env.DEFT_CLAUDE_PERMISSION_MODE?.trim() === 'acceptEdits';
  const announceRunning = () => safeStdout(cliKind
    ? `${agentName()} is running. Mention ${connectedIdentity.slug ? `@${connectedIdentity.slug}` : 'it'} in Deft and it answers from this computer.\n${describeReach(folder, mayChange)}\nKeep this window open. To stop, close it or press Ctrl+C.`
    : `Starting @deft/agent-bridge echo worker (${client.workerId}) against ${client.channelUrl}`);

  let signOutPending = false;
  let nextCheck = performance.now() + 60_000;
  const pauseForSignIn = () => {
    if (!cliKind || localState === 'signed-out') return;
    localState = 'signed-out';
    signOutPending = true;
    const { name, signIn } = PROGRAM[cliKind];
    safeStderr(`${name} is signed out. Work is paused. In another window, run: ${signIn}`);
  };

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
        claudePermissionMode: env.DEFT_CLAUDE_PERMISSION_MODE as ClaudePermissionMode | undefined,
        claudeAllowedTools: env.DEFT_CLAUDE_ALLOWED_TOOLS,
        env,
        spawnImpl: io.spawnImpl,
        onSignedOut: pauseForSignIn,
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

  let ended: { state: DeftAgentBridgeWorkerState; error?: unknown } = { state: 'idle' };
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs,
    pollIntervalMs,
    pausedPollIntervalMs,
    handler,
    onOlderProgram: warnAboutOlderProgram,
    readyToPoll: !cliKind ? undefined : async (signal) => {
      if (localState !== 'signed-out') {
        if (!io.checkProgram || performance.now() < nextCheck) return true;
        nextCheck = performance.now() + 60_000;
        if (await checkProgram(false) !== 'signed-out') return true;
        pauseForSignIn();
      }
      if (signOutPending) {
        await client.reportStatus({ state: 'idle', programState: 'signed_out', signal });
        signOutPending = false;
        return false;
      }
      // A failed or inconclusive check never clears a known sign-out.
      const next = await checkProgram(false);
      const programState = next === 'ready' ? 'ready' : next === 'missing' ? 'not_installed' : 'signed_out';
      await client.reportStatus({ state: 'idle', programState, signal });
      if (next !== 'ready') return false;
      localState = next;
      nextCheck = performance.now() + 60_000;
      announceRunning();
      return true;
    },
    onStateChange: (state, error) => {
      if (state === 'paused') safeStderr(PAUSED_LINE);
      if (state === 'unhealthy' && error instanceof DeftAgentBridgeError) safeStderr(error.message);
      if (state === 'running' && (ended.state === 'paused' || ended.state === 'unhealthy')) safeStdout('This agent is running again.');
      ended = { state, error };
    },
    onError: (error, context) => {
      // A pause, a removal and a refused key each have their own plain line.
      if (hasErrorCode(error, AGENT_PAUSED) || hasErrorCode(error, AGENT_UNHEALTHY) || hasErrorCode(error, AGENT_REMOVED)) return;
      if (context.phase === 'poll' && error instanceof DeftAgentBridgeError && error.status === 401) return;
      const message = error instanceof Error ? error.message : String(error);
      safeStderr(`[deft-agent-bridge] ${context.phase}${context.eventId ? ` (${context.eventId})` : ''}: ${message}`);
    },
  });

  if (localState !== 'signed-out') announceRunning();
  const stopWorker = () => { void worker.stop(); };
  const running = worker.start();
  if (stopped.aborted) stopWorker();
  else stopped.addEventListener('abort', stopWorker, { once: true });
  await running;
  stopped.removeEventListener('abort', stopWorker);

  if (ended.state === 'removed') return endRemoved();
  if (ended.state === 'access_changed') {
    safeStdout(`Access to ${agentName()} changed in Deft, so this window has stopped.`);
    return 0;
  }
  if (ended.state === 'replaced') {
    const other = ended.error instanceof DeftAgentBridgeError
      ? (ended.error.body as { worker_id?: unknown } | null)?.worker_id
      : undefined;
    safeStdout(`${agentName()} was started ${placeOf(other, computerMark(connection.channelToken, homeDir))}, so this one has stopped.`);
    return 0;
  }
  if (ended.state === 'reconnect_required') {
    safeStderr('Deft does not accept these keys any more. Start it again and paste a new setup code from the agent\'s Developer page in Deft.');
    return 1;
  }
  if (cliKind) {
    // So Deft shows it as not running at once. It is not worth waiting for.
    const enough = new AbortController();
    const timer = setTimeout(() => enough.abort(new Error('Deft did not answer')), OFFLINE_REPORT_TIMEOUT_MS);
    await client.reportStatus({ state: 'offline', signal: enough.signal }).catch(() => {});
    clearTimeout(timer);
    safeStdout(`${agentName()} has stopped.`);
  }
  return 0;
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
