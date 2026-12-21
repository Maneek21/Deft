#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  DeftAgentBridgeClient,
  redactMultipleSecrets,
  type AgentChannelEvent,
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
import { DeftAgentBridgeWorker } from './worker.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetchImpl?: FetchLike;
  spawnImpl?: SpawnLike;
  signal?: AbortSignal;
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
  'Usage: deft-agent-bridge [--probe | --echo | --claude-code | --codex]',
  '',
  'Modes:',
  '  --probe        Poll for a certification.challenge event only (safe on live employees), ack it, and reply with its nonce.',
  '  --echo         Run a reference verification worker that echoes incoming chat, task, and document-comment events (for test employees only).',
  '  --claude-code  Run a personal owner-only listener backed by your signed-in local Claude Code CLI (`claude --print`).',
  '  --codex        Run a personal owner-only listener backed by your signed-in local Codex CLI (`codex exec`).',
  '',
  'Required environment variables:',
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
  '  DEFT_CLI_CWD                  Optional working directory for --claude-code / --codex',
  '  DEFT_CLI_TIMEOUT_MS           Per-event CLI timeout in ms (default: 180000)',
  '  DEFT_CLAUDE_BIN               Optional explicit path to the Claude Code executable',
  '  DEFT_CLAUDE_PERMISSION_MODE   default | plan | acceptEdits (default: default)',
  '  DEFT_CLAUDE_ALLOWED_TOOLS     MCP tool allowlist for Claude Code (default: mcp__deft__*)',
  '  DEFT_CODEX_BIN                Optional explicit path to the Codex executable',
  '  DEFT_CODEX_SANDBOX            read-only | workspace-write (default: read-only)',
].join('\n');

export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  },
): Promise<number> {
  const channelToken = env.DEFT_CHANNEL_TOKEN?.trim();
  const mcpToken = env.DEFT_MCP_TOKEN?.trim();
  const safeStdout = (line: string) => io.stdout(redactMultipleSecrets(line, [channelToken, mcpToken]));
  const safeStderr = (line: string) => io.stderr(redactMultipleSecrets(line, [channelToken, mcpToken]));

  const isHelp = argv.includes('--help') || argv.includes('-h');
  const isProbe = argv.includes('--probe');
  const isEcho = argv.includes('--echo');
  const isClaudeCode = argv.includes('--claude-code');
  const isCodex = argv.includes('--codex');
  const selectedModes = [isProbe, isEcho, isClaudeCode, isCodex].filter(Boolean).length;

  if (isHelp || selectedModes !== 1) {
    (isHelp ? safeStdout : safeStderr)(USAGE);
    return isHelp ? 0 : 2;
  }

  const channelUrl = env.DEFT_CHANNEL_URL?.trim();
  if (!channelUrl || !channelToken) {
    safeStderr('Error: DEFT_CHANNEL_URL and DEFT_CHANNEL_TOKEN environment variables are required.');
    return 2;
  }

  const leaseMs = parsePositiveInt(env.DEFT_LEASE_MS, AGENT_CHANNEL_DEFAULT_LEASE_MS);
  const pollIntervalMs = parsePositiveInt(env.DEFT_POLL_INTERVAL_MS, 1_000);
  const probeTimeoutMs = parsePositiveInt(env.DEFT_PROBE_TIMEOUT_MS, 15_000);
  const cliTimeoutMs = parsePositiveInt(env.DEFT_CLI_TIMEOUT_MS, DEFAULT_CLI_TIMEOUT_MS);

  const client = new DeftAgentBridgeClient({
    channelUrl,
    channelToken,
    workerId: env.DEFT_WORKER_ID,
    fetchImpl: io.fetchImpl,
  });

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

  const cliKind: PersonalCliKind | null = isClaudeCode ? 'claude-code' : isCodex ? 'codex' : null;
  let connectedOwnerUserId: string | null = env.DEFT_OWNER_USER_ID?.trim() || null;
  let connectedIdentity: { name?: string | null; slug?: string | null } = {};

  if (cliKind) {
    try {
      const connected = await client.connect({ signal: io.signal });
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
      const hasMcpUrl = Boolean(env.DEFT_MCP_URL?.trim());
      const hasMcpToken = Boolean(mcpToken);
      if (hasMcpUrl !== hasMcpToken) {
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
        cwd: env.DEFT_CLI_CWD,
        timeoutMs: cliTimeoutMs,
        mcpUrl: env.DEFT_MCP_URL,
        mcpToken,
        channelToken,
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

  const modeLabel = cliKind ? `${cliKind} personal owner-only` : 'echo';
  safeStdout(`Starting @deft/agent-bridge ${modeLabel} worker (${client.workerId}) against ${client.channelUrl}`);
  try {
    await worker.start();
    return 0;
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
