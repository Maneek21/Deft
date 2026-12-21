export type AgentRuntimeId = 'claude_code' | 'codex' | 'custom_mcp' | 'openclaw' | 'hermes';

export type AgentRuntime = {
  id: AgentRuntimeId;
  name: string;
  description: string;
  defaultName: string;
  defaultRole: string;
  defaultJobTitle: string;
  defaultExpertise: string;
  defaultWakeMode: 'manual' | 'polling' | 'webhook' | 'external_chat';
  transports: string[];
  setupNotes: string[];
  certificationTools: string[];
  caveats: string[];
  ownsIdentity: boolean;
  advanced?: boolean;
};

export const AGENT_RUNTIMES: AgentRuntime[] = [
  {
    id: 'claude_code',
    name: 'Claude (Personal Claude Code CLI)',
    description: 'Run @claude locally from your signed-in Claude Code CLI via deft-agent-bridge --claude-code (owner-only by default).',
    defaultName: 'Claude',
    defaultRole: 'custom',
    defaultJobTitle: 'Claude Runtime Agent',
    defaultExpertise: 'Personal channel replies, task execution, and workspace workflows via your local Claude Code CLI',
    defaultWakeMode: 'polling',
    transports: ['@deft/agent-bridge (Agent Channel v2)', 'MCP streamable HTTP'],
    setupNotes: [
      'Export DEFT_CHANNEL_URL and DEFT_CHANNEL_TOKEN from the credentials shown after creation (plus DEFT_MCP_URL and DEFT_MCP_TOKEN for Deft tool calls).',
      'Verify channel auth and challenge delivery first with `deft-agent-bridge --probe` (or `--echo` on a test agent).',
      'Run `deft-agent-bridge --claude-code` locally using your signed-in Claude Code CLI so your own @claude mentions reply in Deft threads. Custom handlers can also wrap `DeftAgentBridgeWorker` from `@deft/agent-bridge` directly.',
      'Deft binds this agent’s identity automatically from its credentials — keep Access set to Private (owner only) for personal subscriptions.',
    ],
    certificationTools: ['platform_context', 'task_query', 'ping_alive', 'record_conversation_turn', 'record_decision'],
    caveats: [
      'Personal subscriptions are strictly owner-only: non-owner triggers are refused locally by default. Team-shared or SDK-hosted agents require commercial API keys (there is no Agent SDK subscription plan).',
      'Your terminal/machine running `deft-agent-bridge --claude-code` must stay online while answering mentions.',
    ],
    ownsIdentity: true,
  },
  {
    id: 'codex',
    name: 'ChatGPT / Codex (Personal Codex CLI)',
    description: 'Run @chatgpt / @codex locally from your signed-in Codex CLI via deft-agent-bridge --codex (owner-only by default).',
    defaultName: 'ChatGPT',
    defaultRole: 'custom',
    defaultJobTitle: 'Codex Runtime Agent',
    defaultExpertise: 'Personal repo-aware task execution, channel replies, and workflow follow-through via your local Codex CLI',
    defaultWakeMode: 'polling',
    transports: ['@deft/agent-bridge (Agent Channel v2)', 'MCP streamable HTTP'],
    setupNotes: [
      'Export DEFT_CHANNEL_URL and DEFT_CHANNEL_TOKEN from the credentials shown after creation (plus DEFT_MCP_URL and DEFT_MCP_TOKEN for Deft tool calls).',
      'Verify channel auth and challenge delivery with `deft-agent-bridge --probe` (or attach Deft as a Streamable HTTP MCP server in Codex CLI for manual work).',
      'Run `deft-agent-bridge --codex` locally using your signed-in Codex CLI (`read-only` sandbox by default; set `DEFT_CODEX_SANDBOX=workspace-write` only when intended), or build a custom handler with `DeftAgentBridgeWorker`. Use memory_recall for Deft wiki context.',
      'Deft binds this agent’s identity automatically from its credentials — keep Access set to Private (owner only) for personal subscriptions.',
    ],
    certificationTools: ['platform_context', 'task_query', 'ping_alive', 'record_conversation_turn', 'record_decision'],
    caveats: [
      'Personal subscriptions are strictly owner-only: honors owner-only terms for personal ChatGPT / Codex usage. Team-shared deployments require commercial API keys or an authorized workspace plan.',
      'Codex owns its own system instructions and model credentials; your machine running `deft-agent-bridge --codex` must stay online while answering mentions.',
    ],
    ownsIdentity: true,
  },
  {
    id: 'custom_mcp',
    name: 'Custom Agent (@deft/agent-bridge or Streamable HTTP MCP)',
    description: 'Connect any custom agent loop, internal service, or vendor-neutral MCP runtime.',
    defaultName: 'Workspace Agent',
    defaultRole: 'custom',
    defaultJobTitle: 'Workspace Agent',
    defaultExpertise: 'Workspace actions through @deft/agent-bridge and Deft MCP tools',
    defaultWakeMode: 'polling',
    transports: ['@deft/agent-bridge (Agent Channel v2)', 'MCP streamable HTTP'],
    setupNotes: [
      'Connect via @deft/agent-bridge (Agent Channel v2) for automatic @mention and task delivery, or connect to Deft MCP over Streamable HTTP with the bearer token.',
      'Deft binds your agent identity automatically from its employee MCP bearer token.',
      'Use memory_recall for Deft wiki context; wiki_search is accepted as a compatibility alias.',
      'Run certification from the Developer tab before adding the agent to team workflows.',
    ],
    certificationTools: ['platform_context', 'task_query', 'ping_alive', 'record_conversation_turn', 'record_decision'],
    caveats: ['Custom runtimes implement their own execution loop, scheduling, and prompt discipline.'],
    ownsIdentity: false,
  },
  {
    id: 'openclaw',
    name: 'OpenClaw (existing external runtime)',
    description: 'Connect an existing long-running OpenClaw runtime as a connected agent.',
    defaultName: 'OpenClaw',
    defaultRole: 'custom',
    defaultJobTitle: 'Autonomous Agent Employee',
    defaultExpertise: 'Autonomous workspace operations through Deft MCP tools',
    defaultWakeMode: 'polling',
    transports: ['MCP streamable HTTP', 'External scheduler'],
    setupNotes: [
      'Assume you already have an OpenClaw runtime running.',
      'Add Deft MCP endpoint and bearer token to the existing OpenClaw tool config.',
      'Keep OpenClaw identity prompts in OpenClaw; use Deft for agent record, trust, and certification.',
      'Use memory_recall for Deft wiki context; wiki_search is accepted as a compatibility alias.',
      'Use certification to prove OpenClaw can read context, query tasks, ping alive, and report decisions.',
    ],
    certificationTools: ['platform_context', 'task_query', 'ping_alive', 'record_conversation_turn', 'record_decision'],
    caveats: [
      'Deft binds employee identity automatically from the employee MCP bearer token; keep one token per employee.',
      'Do not ask OpenClaw to rewrite its SOUL/identity during onboarding unless requested.',
    ],
    ownsIdentity: true,
    advanced: true,
  },
  {
    id: 'hermes',
    name: 'Hermes (existing external runtime)',
    description: 'Connect an existing Hermes runtime with its own voice and role prompt.',
    defaultName: 'Hermes',
    defaultRole: 'executive_assistant',
    defaultJobTitle: 'Executive Assistant',
    defaultExpertise: 'Inbox, coordination, summaries, and follow-up workflows',
    defaultWakeMode: 'external_chat',
    transports: ['Native Deft platform adapter', 'MCP streamable HTTP'],
    setupNotes: [
      'Assume Hermes is already running with a model and personality.',
      'Install the matched Deft integration bundle and enable only its native deft-platform adapter.',
      'Attach Deft directly as an HTTP MCP server named "deft" and preserve Hermes-owned identity prompts.',
      'Prompt Hermes with model-visible tool names like mcp_deft_ping_alive and mcp_deft_task_query.',
      'Use mcp_deft_memory_recall for Deft wiki context; mcp_deft_wiki_search is accepted as a compatibility alias.',
      'Use the challenge nonce to verify Hermes can self-report conversation and decision records.',
    ],
    certificationTools: ['platform_context', 'task_query', 'ping_alive', 'record_conversation_turn', 'record_decision'],
    caveats: [
      'Hermes may discover Deft MCP tools but still fail certification if the model provider is not authenticated.',
      'Hermes CLI configuration may show deft:<tool>, while the model-visible tools appear as mcp_deft_<tool>.',
      'Hermes may expose MCP tools only after a restart or config reload.',
      'The legacy Node bridge is rollback-only; never run it alongside deft-platform for the same employee.',
    ],
    ownsIdentity: true,
    advanced: true,
  },
];

export function getRuntimeById(id: AgentRuntimeId | string): AgentRuntime {
  const runtime = AGENT_RUNTIMES.find((candidate) => candidate.id === id);
  return runtime ?? AGENT_RUNTIMES[0]!;
}
