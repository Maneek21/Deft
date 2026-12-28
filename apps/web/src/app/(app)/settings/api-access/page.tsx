'use client';

import { useState, useEffect, useId } from 'react';
import { api } from '@/lib/api';
import { read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import { useToast, withdrawToast } from '@/components/toast';
import { canManageAgent, OWNER_ONLY_AGENT_NOTE, type AgentManagement } from '@/lib/agent-management';
import Link from 'next/link';
import { Trash2, X, Key, Bot, Server, ShieldCheck } from 'lucide-react';
import { ServiceApiAccessIntro } from './service-api-access-intro';

type ApiKey = {
  id: string;
  name: string;
  key_prefix: string;
  agent_employee_id: string | null;
  permissions: string[];
  rate_limit_per_minute: number;
  rate_limit_per_day: number;
  last_used_at: string | null;
  request_count: number;
  is_active: boolean;
  /** Signs an agent in. It can be ended, for good, and not switched. */
  agent_key?: boolean;
  expires_at: string | null;
  created_at: string;
  /** Sent with each key, including keys of deleted agents. */
  management?: AgentManagement;
};

type AgentEmployee = {
  id: string;
  name: string;
  role: string;
  is_active: boolean;
  owner_left?: boolean;
  management?: AgentManagement;
};

export default function ApiAccessPage() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [employees, setEmployees] = useState<AgentEmployee[]>([]);
  const [confirming, setConfirming] = useState<{ id: string; what: 'delete' | 'end' } | null>(null);
  // The button that asked last: it has the keyboard again when its question closes.
  const [asked, setAsked] = useState<typeof confirming>(null);
  const askedBy = (id: string, what: 'delete' | 'end') => asked?.id === id && asked.what === what;
  const ask = (id: string, what: 'delete' | 'end') => { setAsked(null); setConfirming({ id, what }); };
  const closeQuestion = () => { setAsked(confirming); setConfirming(null); };
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const toast = useToast();
  const failed = (once: string, what: string, reason: string) => toast({ message: `${what} ${reason}`, tone: 'error', once });

  const load = async () => {
    setLoading(true);
    const [list, agents] = await Promise.all([
      read<ApiKey[]>(api.get('/api/api-keys')),
      read<AgentEmployee[]>(api.get('/api/agent-employees')),
    ]);
    setLoadFailed(list.ok ? null : { refused: list.refused });
    if (list.ok) setKeys(list.data);
    if (agents.ok) setEmployees(agents.data);
    setLoading(false);
  };

  useEffect(() => { void load(); }, []);

  const handleDelete = async (id: string) => {
    const deleted = await send(api.delete(`/api/api-keys/${id}`));
    closeQuestion();
    if (!deleted.ok) return failed(`key-delete:${id}`, 'Could not delete the key.', deleted.reason);
    withdrawToast(`key-delete:${id}`);
    withdrawToast(`key-active:${id}`);
    setKeys(prev => prev.filter(k => k.id !== id));
  };

  const handleToggleActive = async (key: ApiKey) => {
    const changed = await read<Partial<ApiKey>>(api.fetch(`/api/api-keys/${key.id}`, {
      method: 'PUT',
      body: JSON.stringify({ is_active: !key.is_active }),
    }));
    closeQuestion();
    if (!changed.ok) return failed(`key-active:${key.id}`, `Could not change ${key.name}.`, changed.reason);
    withdrawToast(`key-active:${key.id}`);
    setKeys(prev => prev.map(k => k.id === key.id ? { ...k, ...changed.data } : k));
  };

  const getEmployeeName = (id: string | null) => {
    if (!id) return null;
    const emp = employees.find(e => e.id === id);
    return emp?.name || null;
  };
  // What ending this key asks for. A deleted agent has no page to make a new key on; one whose owner left is taken over first.
  const endQuestion = (k: ApiKey) => 'This key stops working at once and can\'t be turned on again.'
    + (employees.some(e => e.id === k.agent_employee_id && !e.owner_left)
      ? ' The agent needs a new key, and its document access has to be given again. To keep that access, make a new key on the agent\'s page instead: that ends this one too.' : '');
  // A key bound to an agent that is or was an owner or admin is the owner's to change.
  const keyLocked = (k: ApiKey) => !canManageAgent(k.management ?? (k.agent_employee_id ? employees.find(e => e.id === k.agent_employee_id)?.management : undefined));

  if (loading) {
    return (
      <div className="p-6 max-w-[820px]">
        <p className="text-[13px]" style={{ color: 'var(--muted)' }}>Loading...</p>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
    <div className="p-6 max-w-[820px]">
      <div className="mb-4 flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="deft-page-title">
            Service API access
          </h1>
          <ServiceApiAccessIntro />
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-3 mb-5">
        <AccessNote
          icon={Bot}
          title="Personal AI connections"
          body="Connect Claude, Codex, or ChatGPT with tokens and grants that act as you."
          href="/settings/mcp-access"
          cta="Manage personal connections"
        />
        <AccessNote
          icon={Server}
          title="Service runtimes"
          body="A program that runs on its own connects as an agent employee, with its own token, trust level and limits."
          href="/settings/agent-employees"
          cta="Manage agent employees"
        />
        <AccessNote
          icon={ShieldCheck}
          title="Rotate on exposure"
          body="End or delete any key that was pasted into an unsafe place. To stop an agent altogether, pause it."
        />
      </div>

      {/* Key list */}
      {loadFailed ? (
        <LoadFailed what="service keys" refused={loadFailed.refused} onRetry={() => void load()} />
      ) : keys.length === 0 ? (
        <div
          className="deft-soft-card p-8 text-center"
        >
          <Key size={32} style={{ color: 'var(--muted)', margin: '0 auto 12px' }} />
          <p className="text-[14px] font-medium mb-1" style={{ color: 'var(--foreground)' }}>
            No service keys yet
          </p>
          <p className="text-[12px]" style={{ color: 'var(--muted)' }}>
            New service keys are not created on this page; see above.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {keys.map(k => (
            <div
              key={k.id}
              className={`deft-soft-card flex flex-col gap-2 px-4 py-3 ${confirming?.id === k.id ? '' : 'md:flex-row md:items-center md:gap-3'}`}
            >
              {/* Title row */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <p
                    title={k.name}
                    className="text-[14px] font-medium truncate"
                    style={{ color: 'var(--foreground)' }}
                  >
                    {k.name}
                  </p>
                  {!k.is_active && (
                    <span
                      className="text-[11px] px-2 py-0.5 rounded-full"
                      style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                    >
                      Inactive
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                  <code
                    className="text-[12px]"
                    style={{ fontFamily: 'monospace', color: 'var(--muted)' }}
                  >
                    {k.key_prefix}...
                  </code>
                  {getEmployeeName(k.agent_employee_id) && (
                    <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      {getEmployeeName(k.agent_employee_id)}
                    </span>
                  )}
                  <span className="text-[11px] px-2 py-0.5 rounded-full" style={{ background: 'var(--surface)', color: 'var(--muted)' }}>
                    {k.permissions.includes('mcp:read') && !k.permissions.includes('mcp:full') ? 'read-only' : 'full access'}
                  </span>
                  {k.last_used_at && (
                    <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      Last used {new Date(k.last_used_at).toLocaleDateString('en', { month: 'short', day: 'numeric' })}
                    </span>
                  )}
                  <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {k.request_count.toLocaleString()} requests
                  </span>
                </div>
              </div>

              {/* Actions row — inline on md+, below the title on mobile and while it asks */}
              {keyLocked(k) ? (
                <span className="flex-shrink-0 text-[11px]" style={{ color: 'var(--muted)' }} title={OWNER_ONLY_AGENT_NOTE}>
                  Owner only
                </span>
              ) : (
              <div className="flex flex-wrap items-center gap-3 flex-shrink-0">
                {!k.is_active && employees.some(agent => agent.id === k.agent_employee_id && agent.owner_left) ? (
                  <Link className="deft-btn deft-btn-secondary deft-btn-sm" href={`/settings/agent-employees/${k.agent_employee_id}/access`}>Take over</Link>
                ) : k.agent_key && !k.is_active ? (
                  // A deleted agent has no page to make one on.
                  employees.some(agent => agent.id === k.agent_employee_id) && (
                    <Link className="deft-btn deft-btn-secondary deft-btn-sm" href={`/settings/agent-employees/${k.agent_employee_id}/developer`}>Make a new key</Link>
                  )
                ) : k.agent_key ? (
                  confirming?.id === k.id && confirming.what === 'end' ? (
                    <Question label={`End ${k.name}`} text={endQuestion(k)} onConfirm={() => handleToggleActive(k)} onKeep={closeQuestion} />
                  ) : (
                    <button type="button" autoFocus={askedBy(k.id, 'end')} onClick={() => ask(k.id, 'end')} className="deft-btn deft-btn-secondary deft-btn-sm">
                      End key
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={k.is_active}
                    aria-label={`${k.name} is active`}
                    onClick={() => handleToggleActive(k)}
                    className="deft-control deft-control-sm flex shrink-0 items-center justify-center"
                    title={k.is_active ? 'Deactivate' : 'Activate'}
                  >
                    <span
                      className="deft-switch relative block h-[18px] w-8 rounded-full border"
                      style={{
                        background: k.is_active ? 'var(--accent-fill)' : 'var(--outline)',
                        borderColor: k.is_active ? 'var(--primary-container)' : 'var(--input-border)',
                      }}
                    >
                      <span className="deft-switch-thumb absolute top-px h-3.5 w-3.5 rounded-full" style={{ background: 'white', left: 1, transform: k.is_active ? 'translateX(14px)' : 'none' }} />
                    </span>
                  </button>
                )}

                {/* Delete: not next to the question of ending the key */}
                {confirming?.id === k.id && confirming.what === 'end' ? null : confirming?.id === k.id && confirming.what === 'delete' ? (
                  <Question label={`Delete ${k.name}`} onConfirm={() => handleDelete(k.id)} onKeep={closeQuestion} />
                ) : (
                  <button
                    type="button"
                    autoFocus={askedBy(k.id, 'delete')}
                    onClick={() => ask(k.id, 'delete')}
                    className="deft-icon-button"
                    title="Delete key"
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
    </div>
  );
}

/** The question before a key is ended or deleted. The keyboard starts on keeping it. */
function Question({ label, text, onConfirm, onKeep }: { label: string; text?: string; onConfirm: () => void; onKeep: () => void }) {
  const id = useId();
  const describedBy = text && id;
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
      {text && <p id={id} className="w-full text-[12px]" style={{ color: 'var(--text-secondary)' }}>{text}</p>}
      <button type="button" onClick={onConfirm} aria-describedby={describedBy} className="deft-btn deft-btn-danger deft-btn-sm">
        Confirm
      </button>
      <button type="button" autoFocus onClick={onKeep} aria-describedby={describedBy} aria-label="Keep this key" className="deft-icon-button">
        <X size={12} />
      </button>
    </div>
  );
}

function AccessNote({
  icon: Icon,
  title,
  body,
  href,
  cta,
}: {
  icon: typeof Bot;
  title: string;
  body: string;
  href?: string;
  cta?: string;
}) {
  const content = (
    <>
      <Icon size={16} strokeWidth={1.75} className="text-[var(--primary)]" />
      <p className="text-[13px] font-semibold mt-3" style={{ color: 'var(--foreground)' }}>{title}</p>
      <p className="text-[12px] leading-relaxed mt-1" style={{ color: 'var(--muted)' }}>{body}</p>
      {cta && (
        <p className="text-[11px] font-medium mt-3" style={{ color: 'var(--primary)' }}>{cta}</p>
      )}
    </>
  );
  const className = "deft-soft-card p-4 text-left";
  if (href) {
    return <Link href={href} className={className}>{content}</Link>;
  }
  return <div className={className}>{content}</div>;
}
