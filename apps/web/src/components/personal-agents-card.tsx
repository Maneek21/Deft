'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentBridgeSetup } from '@/components/agent-bridge-setup';
import { AgentUsageNumbers } from '@/components/agent-usage-numbers';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { useAgentStatusPoll } from '@/hooks/use-agent-status-poll';
import { api } from '@/lib/api';
import { useChatContext } from '@/lib/chat-context';
import { bringIntoView, read, send } from '@/lib/settings-request';

export type PersonalProgram = 'claude' | 'codex';
type Keys = { mcp: string; channel: string };
export type PersonalAgent = {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  program: PersonalProgram;
  is_active: boolean;
  paused_by_admin: boolean;
  status: { state: string; title: string; detail: string } | null;
  daily_action_count: number;
  max_daily_actions: number;
};
export type PersonalAgents = {
  enabled: boolean;
  can_connect: boolean;
  can_change_setting: boolean;
  programs: Array<{ id: PersonalProgram; name: string }>;
  agents: PersonalAgent[];
  mcp_url: string;
  channel_url: string;
};

const KIND = { claude: 'claude_code', codex: 'codex' } as const;
const muted = 'text-[var(--on-surface-variant)]';

function statusOf(agent: PersonalAgent, ownersCall: boolean): { title: string; detail: string } {
  if (agent.is_active || !agent.status) return agent.status ?? { title: agent.name, detail: '' };
  return {
    title: `${agent.name} is paused`,
    detail: ownersCall ? 'It answers nothing until you resume it.' : 'An owner or admin paused it. Ask them to resume it.',
  };
}

/**
 * A person's own Claude and Codex in Deft: connect one with a code and a
 * command, say hello, and manage it. The code holds its keys, so it stays in
 * this page's memory until the page is left.
 */
export function PersonalAgentsCard() {
  const { openDmWith, refreshOrgMembers } = useChatContext();
  const [data, setData] = useState<PersonalAgents | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const [keys, setKeys] = useState<Partial<Record<string, Keys>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ program: PersonalProgram; reason: string } | null>(null);
  const [asking, setAsking] = useState<{ agent: PersonalAgent; what: 'remove' | 'renew' } | null>(null);
  const codeButton = useRef<HTMLButtonElement>(null);
  const [justMade, setJustMade] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    const answer = await read<PersonalAgents>(api.fetch('/api/personal-agents', { signal }));
    if (signal?.aborted) return;
    if (answer.ok) { setData(answer.data); setFailed(null); } else setFailed({ refused: answer.refused });
  }, []);
  const waiting = data?.agents.some((agent) => agent.is_active && agent.status?.state !== 'ready') ?? false;
  useAgentStatusPoll(load, waiting ? 5_000 : 30_000, true);
  // The pressed button is gone once the code is there, so the keyboard goes to the code.
  useEffect(() => {
    if (!justMade || busy || !codeButton.current) return;
    codeButton.current.focus();
    setJustMade(false);
  }, [justMade, busy, data]);

  if (failed && !data) {
    return <LoadFailed what="your own Claude and Codex" refused={failed.refused} onRetry={() => void load()} />;
  }
  if (!data) return <p role="status" className={`text-sm ${muted}`}>Loading your own Claude and Codex…</p>;
  // A guest can't have one, so there is nothing to offer.
  if (!data.can_connect) return null;

  const act = async (program: PersonalProgram, task: () => Promise<string | null>) => {
    setBusy(program);
    setProblem(null);
    const reason = await task();
    if (reason) setProblem({ program, reason });
    await load();
    setBusy(null);
  };
  const connect = (program: PersonalProgram) => act(program, async () => {
    const answer = await read<{ agent: PersonalAgent; keys: Keys }>(api.post('/api/personal-agents', { program }));
    if (!answer.ok) return answer.reason;
    const { agent, keys: made } = answer.data;
    setKeys((current) => ({ ...current, [agent.id]: made }));
    setJustMade(true);
    refreshOrgMembers?.();
    return null;
  });
  const renew = (agent: PersonalAgent) => act(agent.program, async () => {
    const answer = await read<{ keys: Keys }>(api.post(`/api/personal-agents/${agent.id}/setup-code`));
    if (!answer.ok) return answer.reason;
    setKeys((current) => ({ ...current, [agent.id]: answer.data.keys }));
    setJustMade(true);
    return null;
  });
  const change = (agent: PersonalAgent, what: 'pause' | 'resume' | 'remove') => act(agent.program, async () => {
    const answer = await send(what === 'remove' ? api.delete(`/api/agent-employees/${agent.id}`) : api.post(`/api/agent-employees/${agent.id}/${what}`));
    if (!answer.ok) return answer.reason;
    if (what === 'remove') setKeys(({ [agent.id]: _gone, ...rest }) => rest);
    refreshOrgMembers?.();
    return null;
  });
  const sayHello = (agent: PersonalAgent) => act(agent.program, async () =>
    (await openDmWith(agent.user_id, agent.name)) ? null : 'Could not open the direct message. Try again.');

  return (
    <section aria-labelledby="own-agents-heading" className="deft-soft-card min-w-0 p-5" data-personal-agents="">
      <h2 id="own-agents-heading" className="deft-section-title">Your own Claude and Codex in Deft</h2>
      <p className={`mt-1 text-sm leading-6 ${muted}`}>
        Mention @claude or @codex and the one on your computer answers. Only you can use it, and it sees at most what you see.
      </p>
      {!data.enabled && (
        <p role="note" className="mt-3 rounded-xl bg-[var(--status-review-bg)] px-3 py-2 text-sm text-[var(--on-surface)]">
          Personal agents are off in this workspace. {data.can_change_setting ? 'You can turn them on under Agent employees.' : 'An owner or admin can turn them on.'}
        </p>
      )}
      <ul className="mt-4 space-y-3">
        {data.programs.map((program) => {
          const agent = data.agents.find((each) => each.program === program.id);
          const made = agent ? keys[agent.id] ?? null : null;
          const working = busy === program.id;
          const mayAct = agent ? !agent.paused_by_admin || data.can_change_setting : false;
          const status = agent ? statusOf(agent, !agent.paused_by_admin) : null;
          const ready = Boolean(data.enabled && agent?.is_active && agent.status?.state === 'ready');
          return (
            <li key={program.id} className="min-w-0 rounded-xl border border-[var(--ghost-border)] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-52 [overflow-wrap:anywhere]">
                  <h3 className="text-sm font-semibold text-[var(--on-surface)]">{program.name}</h3>
                  {!agent && <p className={`mt-0.5 text-sm ${muted}`}>Not connected</p>}
                  {agent && data.enabled && (
                    <p role="status" className="mt-0.5 text-sm">
                      <span className="font-medium text-[var(--on-surface)]">{status!.title}</span>
                      {status!.detail && <span className={`block ${muted}`}>{status!.detail}</span>}
                    </p>
                  )}
                  {agent && (
                    <p className={`mt-1 text-xs ${muted}`}>
                      Others see “{agent.name}”. {agent.daily_action_count} of {agent.max_daily_actions} actions today.
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {!agent && data.enabled && (
                    <button type="button" disabled={busy !== null} onClick={() => void connect(program.id)} className="deft-btn deft-btn-secondary deft-btn-sm">
                      {working ? 'Connecting…' : `Connect ${program.name}`}
                    </button>
                  )}
                  {agent && ready && (
                    <button type="button" disabled={busy !== null} onClick={() => void sayHello(agent)} className="deft-btn deft-btn-primary deft-btn-sm">Say hello</button>
                  )}
                  {agent && mayAct && (
                    <>
                      <button type="button" disabled={busy !== null} onClick={() => void change(agent, agent.is_active ? 'pause' : 'resume')} aria-label={`${agent.is_active ? 'Pause' : 'Resume'} ${program.name}`} className="deft-btn deft-btn-secondary deft-btn-sm">
                        {agent.is_active ? 'Pause' : 'Resume'}
                      </button>
                      <button type="button" disabled={busy !== null} onClick={() => setAsking({ agent, what: 'remove' })} aria-label={`Remove ${program.name}`} className="deft-btn deft-btn-ghost deft-btn-sm">Remove</button>
                    </>
                  )}
                </div>
              </div>
              {agent && <AgentUsageNumbers id={agent.id} className="mt-3" />}
              {problem?.program === program.id && (
                <p role="alert" ref={bringIntoView} className="mt-3 rounded-xl bg-[var(--danger-subtle)] px-3 py-2 text-sm text-[var(--on-surface)]">{problem.reason}</p>
              )}
              {agent && data.enabled && agent.is_active && (
                <SetupSteps open={made !== null && !ready} label={made ? 'Setup steps' : 'Start it again, or on another computer'}>
                  <AgentBridgeSetup
                    agent={{ kind: KIND[agent.program], name: program.name, slug: agent.slug, mcpUrl: data.mcp_url, channelUrl: data.channel_url }}
                    keys={made}
                    copyRef={codeButton}
                    makeCode={!made && (
                      <button type="button" disabled={busy !== null} onClick={() => setAsking({ agent, what: 'renew' })} className="deft-btn deft-btn-secondary">New setup code</button>
                    )}
                  />
                </SetupSteps>
              )}
            </li>
          );
        })}
      </ul>
      {data.agents.length > 0 && data.enabled && (
        <p className={`mt-3 text-xs ${muted}`}>To use yours in a room, add it to that room’s members. It leaves when you do.</p>
      )}
      {asking && (
        <ConfirmDialog
          title={asking.what === 'remove' ? `Remove your ${asking.agent.program === 'claude' ? 'Claude' : 'Codex'}?` : 'Make a new setup code?'}
          message={asking.what === 'remove'
            ? 'It stops at once and leaves every room. Its messages stay. You can connect a new one later.'
            : 'The code you used before stops working at once.'}
          confirmLabel={asking.what === 'remove' ? 'Remove' : 'Make new code'}
          danger={asking.what === 'remove'}
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            const { agent, what } = asking;
            setAsking(null);
            void (what === 'remove' ? change(agent, 'remove') : renew(agent));
          }}
        />
      )}
    </section>
  );
}

/** Open by itself while there is a fresh code to paste; after that, one press away. */
function SetupSteps({ open, label, children }: { open: boolean; label: string; children: React.ReactNode }) {
  const [shown, setShown] = useState(open);
  useEffect(() => setShown(open), [open]);
  return (
    <details open={shown} onToggle={(event) => setShown(event.currentTarget.open)} className="mt-3 border-t border-[var(--ghost-border)] pt-3">
      <summary className="cursor-pointer py-1 max-[720px]:py-3 pointer-coarse:py-3 text-sm font-medium text-[var(--on-surface)]">{label}</summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}
