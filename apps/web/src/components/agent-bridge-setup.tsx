'use client';

import { useEffect, useId, useState, type ReactNode, type RefObject } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyOrShow } from '@/lib/copy-text';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { AGENT_BRIDGE_FILE, OWN_AGENT_PROGRAM, agentSetupCode, agentStartCommand, type OwnAgent } from '@/lib/agent-bridge-setup';

type System = 'mac-linux' | 'windows';

/**
 * How a person starts their own @claude or @codex: run one command, then paste the setup code it asks for. Shown when
 * the agent is made and later on its Developer page, where `makeCode` offers a new code because Deft never keeps the keys.
 */
export function AgentBridgeSetup({ agent, keys, makeCode, copyRef, file = AGENT_BRIDGE_FILE }: {
  agent: OwnAgent;
  keys: { mcp: string; channel: string } | null;
  /** The button that makes a new code, with what it does to the old one. */
  makeCode?: ReactNode;
  copyRef?: RefObject<HTMLButtonElement | null>;
  file?: string;
}) {
  const id = useId();
  const [system, setSystem] = useState<System>('mac-linux');
  const [origin, setOrigin] = useState('');
  const [copied, setCopied] = useState<'code' | 'command' | null>(null);
  // Read after the first render: the server does not know the visitor's computer.
  useEffect(() => {
    setOrigin(window.location.origin);
    if (/^win/i.test(navigator.platform)) setSystem('windows');
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const program = OWN_AGENT_PROGRAM[agent.kind];
  const command = agentStartCommand(agent, origin, system === 'windows', file);
  const copy = async (what: 'code' | 'command', value: string) => {
    if (await copyOrShow(value)) setCopied(what);
  };

  if (!file) {
    return (
      <p className="text-sm text-[var(--on-surface-variant)]">
        This server has no agent download yet. Whoever runs it can add one with{' '}
        <code className="font-mono">pnpm --filter @deft/web agent-bridge:build</code> and a restart.
      </p>
    );
  }

  return (
    <div>
    <ol className="list-decimal space-y-4 pl-5 text-sm text-[var(--on-surface)]">
      <li>
        Use a computer where {program} is signed in. It needs Node.js 20 or newer
        (<a href="https://nodejs.org" target="_blank" rel="noreferrer" className="underline">get Node.js</a>).
      </li>
      <li>
        <p>Open a terminal there and run this command.</p>
        <SegmentedTabs
          label="Your computer"
          items={[{ id: 'mac-linux', label: 'Mac or Linux' }, { id: 'windows', label: 'Windows' }]}
          value={system}
          onChange={setSystem}
          panelId={`${id}-command`}
          className="mt-2"
        />
        <div
          id={`${id}-command`}
          role="tabpanel"
          aria-labelledby={segmentedTabId(`${id}-command`, system)}
          className="mt-2 flex items-start gap-2 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-3 py-2"
        >
          <code className="min-w-0 flex-1 break-all font-mono text-xs">{command}</code>
          <button type="button" onClick={() => copy('command', command)} className="deft-icon-button flex-shrink-0" title="Copy command" aria-label="Copy command">
            {copied === 'command' ? <Check size={14} /> : <Copy size={14} />}
          </button>
        </div>
      </li>
      <li>
        <p>{keys ? 'When it asks, paste this setup code. It holds this agent’s keys, so keep it private.' : 'When it asks for a setup code, make one here and paste it.'}</p>
        {keys && (
          <input
            type="text"
            readOnly
            value={agentSetupCode(agent, keys)}
            aria-label="Setup code"
            onFocus={(event) => event.currentTarget.select()}
            className="deft-input mt-2 w-full font-mono"
          />
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {keys && (
            <button type="button" ref={copyRef} onClick={() => copy('code', agentSetupCode(agent, keys))} className="deft-btn deft-btn-primary">
              {copied === 'code' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copied === 'code' ? 'Copied' : 'Copy setup code'}
            </button>
          )}
          {makeCode}
        </div>
      </li>
      <li>Leave that window open. {agent.name} answers while it runs. Next time, the same command starts without asking.</li>
    </ol>
    </div>
  );
}
