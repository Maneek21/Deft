export type AgentRuntimeRecovery = {
  state: 'ready' | 'setup_required' | 'offline' | 'incompatible' | 'degraded' | 'delivery_failed' | 'backlogged' | 'certifying' | 'paused' | 'stopped';
  title: string;
  detail: string;
  action: 'none' | 'regenerate_channel_token' | 'send_channel_test' | 'inspect_queue';
};

/** Claude Code and Codex: started by one person on their own computer. Connected is all it takes; there is no check to pass. */
function describeOwnAgent(input: {
  name: string;
  hasChannelToken: boolean;
  connectionStatus?: string | null;
  lastSeenAt?: Date | null;
  pendingDeliveries: number;
  viewerNote?: string | null;
}, stale: boolean): AgentRuntimeRecovery {
  const { name } = input;
  if (!input.hasChannelToken || !input.lastSeenAt) return {
    state: 'setup_required',
    title: `${name} is not connected`,
    detail: 'Follow the steps below on your computer. This page tells you when it works.',
    action: 'none',
  };
  if (input.connectionStatus !== 'connected' || stale) return {
    state: 'offline',
    title: `${name} is not running`,
    detail: 'Start it again with the command below. It answers while that window is open.',
    action: 'none',
  };
  if (input.pendingDeliveries > 5) return {
    state: 'backlogged',
    title: `${input.pendingDeliveries} questions are waiting for ${name}`,
    detail: 'It answers them one at a time.',
    action: 'none',
  };
  return {
    state: 'ready',
    title: `${name} is connected`,
    detail: input.viewerNote ?? `Mention @${name} in a room it is in, or say hello in a direct message.`,
    action: 'none',
  };
}

export function describeAgentRuntimeRecovery(input: {
  runtimeKind?: string | null;
  name?: string;
  isActive?: boolean;
  unhealthy?: boolean;
  /** Said in place of what to do next, to a viewer the agent does not answer. */
  viewerNote?: string | null;
  hasChannelToken: boolean;
  connectionStatus?: string | null;
  lastSeenAt?: Date | null;
  failedDeliveries: number;
  pendingDeliveries: number;
  certificationStatus?: string | null;
  now?: Date;
}): AgentRuntimeRecovery {
  const now = input.now ?? new Date();
  const stale = !input.lastSeenAt || now.getTime() - input.lastSeenAt.getTime() > 2 * 60_000;
  const name = input.name ?? 'This agent';
  // Stopped comes first, as on the agents page: resuming a stopped agent does not start it.
  if (input.unhealthy) return {
    state: 'stopped',
    title: `${name} is stopped`,
    detail: 'Deft stopped it after repeated errors. An owner or admin can start it again under Recovery options on the agents page.',
    action: 'none',
  };
  if (input.isActive === false) return {
    state: 'paused',
    title: `${name} is paused`,
    detail: 'It takes no new work until someone resumes it on the agents page. Its program can keep running.',
    action: 'none',
  };
  if (input.runtimeKind === 'claude_code' || input.runtimeKind === 'codex') return describeOwnAgent({ ...input, name }, stale);
  if (!input.hasChannelToken) return {
    state: 'setup_required',
    title: 'Connect this employee runtime',
    detail: 'Generate a channel token, add it to the runtime, then send a test event.',
    action: 'regenerate_channel_token',
  };
  if (input.connectionStatus === 'incompatible') return {
    state: 'incompatible',
    title: 'Runtime integration is incompatible',
    detail: 'Install the Hermes integration bundle pinned to this Deft release, then restart its Agent Channel adapter.',
    action: 'send_channel_test',
  };
  if (input.failedDeliveries > 0) return {
    state: 'delivery_failed',
    title: input.failedDeliveries === 1 ? '1 delivery needs attention' : `${input.failedDeliveries} deliveries need attention`,
    detail: 'Inspect the failed event below, retry it after the runtime is healthy, or cancel it if the work is obsolete.',
    action: 'inspect_queue',
  };
  if (input.connectionStatus === 'degraded') return {
    state: 'degraded',
    title: 'Runtime needs attention',
    detail: 'The delivery adapter is checking in, but its Hermes runtime preflight or recent work failed. Inspect the runtime health details before assigning more work.',
    action: 'send_channel_test',
  };
  if (input.connectionStatus !== 'connected' || stale) return {
    state: 'offline',
    title: 'Runtime is not checking in',
    detail: 'Start the runtime and its Agent Channel adapter, then send a test event. Deft will update this page when contact resumes.',
    action: 'send_channel_test',
  };
  if (input.certificationStatus !== 'verified') return {
    state: 'certifying',
    title: 'Transport connected; employee check pending',
    detail: 'Deft will mark this employee ready only after a real Agent Channel assignment, Hermes turn, MCP calls, reply, and memory probe complete.',
    action: 'none',
  };
  if (input.pendingDeliveries > 5) return {
    state: 'backlogged',
    title: `${input.pendingDeliveries} deliveries are waiting`,
    detail: 'The runtime is connected but falling behind. Check its logs and daily action limits before adding more work.',
    action: 'inspect_queue',
  };
  return {
    state: 'ready',
    title: 'Runtime is ready',
    detail: 'The employee passed the end-to-end check, is connected, and has no delivery failures.',
    action: 'none',
  };
}
