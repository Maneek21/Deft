/**
 * What a person needs to run their own @claude or @codex: one setup code to paste and one command to start it.
 * The command runs the agent bridge this workspace serves (apps/web/scripts/agent-bridge/build.mjs); the code is read
 * by packages/agent-bridge/src/setup.ts. The code holds the agent's keys, so it has its own field to copy from and is
 * never part of a command.
 */
export type OwnAgentKind = 'claude_code' | 'codex';

export const OWN_AGENT_PROGRAM: Record<OwnAgentKind, string> = { claude_code: 'Claude Code', codex: 'Codex' };
const FLAG: Record<OwnAgentKind, string> = { claude_code: 'claude-code', codex: 'codex' };

const PLAN: Record<OwnAgentKind, string> = { claude_code: 'Claude', codex: 'ChatGPT' };

/** Why such an agent is not shared, in one line; `owner` is null for the person themselves. */
export function ownAgentAnswersOnly(kind: OwnAgentKind, owner: string | null = null): string {
  return owner === null
    ? `Only you can use it, because it runs on your own ${PLAN[kind]} plan.`
    : `Only ${owner} can use it, because it runs on ${owner}’s own ${PLAN[kind]} plan.`;
}

/** For an agent that was shared before: the setting may be right for the way a company runs it, but not for our program. */
export function ownAgentSharedNote(kind: OwnAgentKind, owner: string | null = null): string {
  return `Started with the command from its Developer page, it answers only ${owner ?? 'you'}, whatever is chosen here, because it runs on ${owner === null ? 'your' : `${owner}’s`} own ${PLAN[kind]} plan. Others can use it only if your company runs it another way.`;
}

/** The agents a person runs on their own computer with one command; every other runtime has its own setup. */
export function ownAgentKind(runtimeKind: string | null | undefined): OwnAgentKind | null {
  return runtimeKind === 'claude_code' || runtimeKind === 'codex' ? runtimeKind : null;
}

export type AgentContact = {
  runtime_kind?: string | null;
  last_mcp_call_at?: string | null;
  channel_last_seen_at?: string | null;
  /** The API's answer: false for a member's own Claude or Codex, which has no schedules. */
  can_have_schedules?: boolean;
};

/**
 * What our program does not do yet, for where an agent's schedule, webhooks and triggers are; null for an agent that
 * does not run in it. One that has called Deft without ever opening the program's channel is connected another way,
 * and collects its waiting work itself.
 */
export function setupCodeNote(agent: AgentContact): string | null {
  if (!ownAgentKind(agent.runtime_kind) || (agent.last_mcp_call_at && !agent.channel_last_seen_at)) return null;
  const answers = 'Claude Code and Codex connected with the setup code answer mentions, tasks and comments.';
  return agent.can_have_schedules === false
    ? `${answers} They do not start on a schedule, webhook, heartbeat or trigger.`
    : `${answers} A schedule can start them, at a set time or with a webhook. Heartbeats and triggers do not yet.`;
}

export type OwnAgent = { kind: OwnAgentKind; name: string; slug: string; mcpUrl: string; channelUrl: string };

export function agentSetupCode(agent: OwnAgent, keys: { mcp: string; channel: string }): string {
  const json = JSON.stringify({
    name: agent.name,
    agent: agent.slug,
    kind: FLAG[agent.kind],
    channel_url: agent.channelUrl,
    channel_token: keys.channel,
    mcp_url: agent.mcpUrl,
    mcp_token: keys.mcp,
  });
  const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return `deft_setup_${base64.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`;
}

/** The file this build serves, from next.config.ts; '' when it was not built. */
export const AGENT_BRIDGE_FILE = process.env.NEXT_PUBLIC_AGENT_BRIDGE_FILE ?? '';

/** `origin` is this workspace's own address. Names the agent, so a second one saved on that computer is never started by mistake. */
export function agentStartCommand(agent: OwnAgent, origin: string, windows: boolean, file = AGENT_BRIDGE_FILE): string {
  const workspace = agent.channelUrl.replace(/^https?:\/\//, '').replace(/\/api\/agent-channel\/v1$/, '');
  // On Windows plain `npx` is a PowerShell script, which many computers refuse to run; `npx.cmd` always starts.
  return `${windows ? 'npx.cmd' : 'npx'} -y ${origin}/downloads/${file} --${FLAG[agent.kind]} --agent ${agent.slug}@${workspace}`;
}
