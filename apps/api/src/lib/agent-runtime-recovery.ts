import { STILL_RUNNING_MS } from './agent-personal-program.js';

export type AgentRuntimeRecovery = {
  state: 'ready' | 'setup_required' | 'offline' | 'incompatible' | 'degraded' | 'delivery_failed' | 'backlogged'
    | 'certifying' | 'paused' | 'stopped' | 'removed' | 'posting_only' | 'daily_limit' | 'over_budget'
    | 'signed_out' | 'not_installed' | 'restricted' | 'working';
  title: string;
  detail: string;
  action: 'none' | 'regenerate_channel_token' | 'send_channel_test' | 'inspect_queue';
};

type RecoveryInput = {
  runtimeKind?: string | null;
  name?: string;
  slug?: string;
  isDeleted?: boolean;
  isActive?: boolean;
  unhealthy?: boolean;
  postingOnly?: boolean;
  dailyLimitReached?: boolean;
  overBudget?: boolean;
  nextReset?: Date | null;
  programState?: unknown;
  busy?: boolean;
  /** Said in place of what to do next, to a viewer the agent does not answer. */
  viewerNote?: string | null;
  hasChannelToken: boolean;
  connectionStatus?: string | null;
  lastSeenAt?: Date | null;
  failedDeliveries: number;
  pendingDeliveries: number;
  certificationStatus?: string | null;
  now?: Date;
};

export function isOwnAgent(kind?: string | null): boolean {
  return kind === 'claude_code' || kind === 'codex';
}

function describeOwnAgent(input: RecoveryInput, name: string, now: Date): AgentRuntimeRecovery {
  const program = input.runtimeKind === 'claude_code' ? 'Claude Code' : 'Codex';
  const note = (state: AgentRuntimeRecovery['state'], title: string, detail: string): AgentRuntimeRecovery =>
    ({ state, title, detail, action: 'none' });
  if (input.viewerNote) return note('restricted', `Access to ${name}`, input.viewerNote);
  if (input.postingOnly) return note('posting_only', `${name} only posts messages.`, 'It does not answer questions.');
  if (input.dailyLimitReached || input.overBudget) {
    const reset = input.nextReset && input.nextReset > now
      ? `The daily reset is scheduled for ${input.nextReset.toISOString().slice(0, 16).replace('T', ' ')} UTC.`
      : 'It can answer again after the daily reset.';
    return input.dailyLimitReached
      ? note('daily_limit', `${name} has reached its daily limit`, reset)
      : note('over_budget', `${name} has used its daily budget`, reset);
  }
  const setup = () => note('setup_required', `${name} is not connected`,
    'Follow the setup steps on your computer. Deft will tell you when it works.');
  if (!input.hasChannelToken) return setup();
  const recent = input.lastSeenAt && now.getTime() - input.lastSeenAt.getTime() < STILL_RUNNING_MS;
  const running = input.busy || (input.connectionStatus === 'connected' && recent);
  if (input.programState === 'signed_out') return note('signed_out', `${program} is signed out`,
    `Sign in to ${program} on the computer that runs ${name}${running ? '.' : `, then start ${name} again.`}`);
  if (input.programState === 'not_installed') return note('not_installed', `${program} is not installed`,
    `Install ${program} on that computer, then start ${name} again.`);
  if (!input.lastSeenAt && !input.busy) return setup();
  if (!running) return note('offline', `${name} is not running`,
    'Start it again with the command below. Keep that window open.');
  const count = input.pendingDeliveries;
  if (count > 0) return note('backlogged', `${count} ${count === 1 ? 'question is' : 'questions are'} waiting for ${name}`,
    'It answers one question at a time.');
  if (input.busy) return note('working', `${name} is working`, 'It will take the next question when it finishes.');
  return note('ready', `${name} is connected`, input.slug
    ? `Mention @${input.slug} in a room it is in, or say hello in a direct message.`
    : 'Say hello in a direct message.');
}

export function describeAgentRuntimeRecovery(input: RecoveryInput): AgentRuntimeRecovery {
  const now = input.now ?? new Date();
  const name = input.name ?? 'This agent';
  const own = isOwnAgent(input.runtimeKind);
  if (input.isDeleted) return {
    state: 'removed',
    title: 'This agent was removed from Deft.',
    detail: '',
    action: 'none',
  };
  // A viewer who cannot ask this agent may see a pause, but not its program's health.
  if (input.unhealthy && !(own && input.viewerNote)) return {
    state: 'stopped',
    title: `${name} is stopped`,
    detail: input.isActive === false
      ? 'It is also paused. An owner or admin must restart it under Recovery options, then resume it on the agents page.'
      : 'Deft stopped it after repeated errors. An owner or admin can start it again under Recovery options on the agents page.',
    action: 'none',
  };
  if (input.isActive === false) return {
    state: 'paused',
    title: `${name} is paused`,
    detail: 'It takes no new work until someone resumes it on the agents page. Its program can keep running.',
    action: 'none',
  };
  if (own) return describeOwnAgent(input, name, now);
  const stale = !input.lastSeenAt || now.getTime() - input.lastSeenAt.getTime() > 2 * 60_000;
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
