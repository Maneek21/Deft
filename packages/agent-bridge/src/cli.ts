#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  DeftAgentBridgeClient,
  redactSecrets,
  type AgentChannelEvent,
  type FetchLike,
} from './client.js';
import { DeftAgentBridgeWorker } from './worker.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetchImpl?: FetchLike;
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
  'Usage: deft-agent-bridge [--probe | --echo]',
  '',
  'Modes:',
  '  --probe   Poll for a certification.challenge event only (safe on live employees), ack it, and reply with its nonce.',
  '  --echo    Run a reference verification worker that echoes incoming chat, task, and document-comment events (for test employees only).',
  '',
  'Required environment variables:',
  '  DEFT_CHANNEL_URL    Base URL of the Deft Agent Channel v1 endpoint (e.g. https://host/api/agent-channel/v1)',
  '  DEFT_CHANNEL_TOKEN  Channel bearer token (never logged)',
  '',
  'Optional environment variables:',
  '  DEFT_WORKER_ID          Stable worker identifier',
  '  DEFT_LEASE_MS           Claim lease duration in ms (default: 120000)',
  '  DEFT_POLL_INTERVAL_MS   Idle poll interval in ms (default: 1000)',
  '  DEFT_PROBE_TIMEOUT_MS   Probe timeout in ms (default: 15000)',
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
  const safeStdout = (line: string) => io.stdout(redactSecrets(line, channelToken));
  const safeStderr = (line: string) => io.stderr(redactSecrets(line, channelToken));

  const isHelp = argv.includes('--help') || argv.includes('-h');
  const isProbe = argv.includes('--probe');
  const isEcho = argv.includes('--echo');

  if (isHelp || (!isProbe && !isEcho) || (isProbe && isEcho)) {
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

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs,
    pollIntervalMs,
    handler: async (event, ctx) => {
      if (ctx.signal.aborted) return;
      const hasChatTarget = typeof event.space_id === 'string' && event.space_id.trim().length > 0;
      const hasInPlaceTarget =
        (event.source_kind === 'task' || event.source_kind === 'document_comment')
        && typeof event.source_id === 'string'
        && event.source_id.trim().length > 0;
      if (!hasChatTarget && !hasInPlaceTarget) {
        return {
          skipReply: true,
          outcome: 'completed',
          detail: `Acknowledged targetless event ${event.kind} (${event.id})`,
        };
      }
      return {
        replyContent: extractEchoContent(event),
        outcome: 'completed',
        summary: `Echoed ${event.kind}`,
      };
    },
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
  if (io.signal) {
    if (io.signal.aborted) {
      handleShutdown();
    } else {
      io.signal.addEventListener('abort', handleShutdown, { once: true });
    }
  }

  safeStdout(`Starting @deft/agent-bridge echo worker (${client.workerId}) against ${client.channelUrl}`);
  try {
    await worker.start();
    return 0;
  } finally {
    process.removeListener('SIGINT', handleShutdown);
    process.removeListener('SIGTERM', handleShutdown);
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
