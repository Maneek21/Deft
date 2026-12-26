/**
 * UX sweep — webhook management page.
 *
 * Backend shipped in Block 3.3 but had no UI; this page lets users
 * list / create / revoke agent webhooks, shown the HMAC signing key exactly
 * once at creation time.
 */
'use client';
import { useState, useEffect, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import ConfirmDialog from '@/components/confirm-dialog';
import { AgentOwnerLeft } from '@/components/agent-owner-left';
import { canManageAgent, othersPersonalAgentNote, OWNER_ONLY_AGENT_NOTE, type AgentManagement, type PersonalAgentFacts } from '@/lib/agent-management';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { useAuth } from '@/lib/auth-context';
import type { AgentContact } from '@/lib/agent-bridge-setup';
import { useSetupCodeNote } from '@/hooks/use-agent-states';
import { Copy, Loader2, Plus, Trash2, Webhook, AlertCircle } from 'lucide-react';

const API_URL = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001').replace(/\/$/, '');

type Webhook = {
  id: string;
  agent_employee_id: string;
  slug: string;
  label: string | null;
  /** False once it has ended: it never takes calls again. */
  enabled: boolean;
  last_fired_at: string | null;
  fire_count: number;
  created_at: string;
  /** Whether calls start a schedule, start nothing while its schedules are off, or no schedule uses it. */
  schedules: 'on' | 'off' | null;
};

type Agent = PersonalAgentFacts & AgentContact & { id: string; name: string; is_active: boolean; management?: AgentManagement };

export default function WebhooksPage() {
  const { user } = useAuth();
  const params = useParams();
  const router = useRouter();
  const employeeId = String(params?.id ?? '');
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [newLabel, setNewLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [createdSecret, setCreatedSecret] = useState<{ hmacKey: string; slug: string; post_url: string } | null>(null);
  const [copyHint, setCopyHint] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [webhookToRevoke, setWebhookToRevoke] = useState<Webhook | null>(null);
  // An agent that is or was an owner or admin: only the owner adds or revokes its webhooks.
  const [agent, setAgent] = useState<Agent | null>(null);
  const locked = !canManageAgent(agent?.management);
  const personalNote = agent && othersPersonalAgentNote(agent, user?.id);
  const startNote = useSetupCodeNote(agent);
  const active = webhooks.filter((webhook) => webhook.enabled !== false);
  const ended = webhooks.filter((webhook) => webhook.enabled === false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    setLoadFailed(false);
    const [hooks, found] = await Promise.all([
      read<{ webhooks?: Webhook[] }>(api.fetch(`/api/agent-webhooks?employee_id=${employeeId}`)),
      read<Agent>(api.fetch(`/api/agent-employees/${employeeId}`)),
    ]);
    if (found.ok) setAgent(found.data);
    if (hooks.ok) {
      setWebhooks(hooks.data.webhooks ?? []);
    } else if (hooks.refused) {
      setForbidden(true);
      setWebhooks([]);
    } else {
      setLoadFailed(true);
      setErr(hooks.reason);
    }
    setLoading(false);
  }, [employeeId]);

  useEffect(() => { load(); }, [load]);

  const create = async () => {
    setCreating(true);
    setErr(null);
    const made = await read<{ hmac_key: string; webhook: Webhook; post_url: string }>(api.post('/api/agent-webhooks', {
      agent_employee_id: employeeId,
      label: newLabel || undefined,
    }));
    if (made.ok) {
      setCreatedSecret({ hmacKey: made.data.hmac_key, slug: made.data.webhook.slug, post_url: made.data.post_url });
      setNewLabel('');
      load();
    } else {
      setErr(made.reason);
    }
    setCreating(false);
  };

  const revoke = async (id: string) => {
    setWebhookToRevoke(null);
    setErr(null);
    const answer = await send(api.delete(`/api/agent-webhooks/${id}`));
    if (answer.ok) load();
    else setErr(answer.reason);
  };

  const copy = async (label: string, value: string) => {
    if (!(await copyOrShow(value))) return;
    setCopyHint(`Copied ${label}`);
    setTimeout(() => setCopyHint(null), 1500);
  };

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
    <div className="mx-auto max-w-4xl p-6">
      <div className="mb-4">
        <button
          type="button"
          onClick={() => router.push('/settings/agent')}
          className="deft-btn deft-btn-ghost deft-btn-sm"
        >
          ← Back to agents
        </button>
        <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere] mt-2 flex items-center gap-2">
          <Webhook className="size-5" /> Webhooks
        </h1>
        <p className="text-sm text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
          Expose this agent to external systems. POSTing JSON to the webhook URL, signed with the HMAC key as
          <code className="mx-1">x-deft-webhook-signature: sha256=&lt;HMAC-SHA256 of the body&gt;</code>,
          fires the agent&apos;s <code>trigger_kind=&quot;webhook&quot;</code> playbook over the payload.
          Requests without a valid signature are refused.
          {agent && agent.can_have_schedules !== false && <> A webhook chosen in one of the agent&apos;s schedules starts that schedule instead.</>}
        </p>
        {startNote && <p className="mt-2 text-sm text-[var(--on-surface)]">{startNote}</p>}
      </div>

      {forbidden && !loading ? (
        <div className="rounded border border-dashed border-[var(--ghost-border)] p-5 text-center text-sm text-[var(--on-surface-variant)]">
          Only workspace owners and admins can manage webhooks.
        </div>
      ) : (<>
      {(locked || (personalNote && !agent.owner_left)) && (
        <div role="note" className="mb-3 rounded border border-[var(--ghost-border)] px-3 py-2 text-xs">{locked ? OWNER_ONLY_AGENT_NOTE : personalNote}</div>
      )}
      {copyHint && <div role="status" className="mb-3 rounded-[10px] bg-[var(--surface-container-high)] px-3 py-1.5 text-xs">{copyHint}</div>}
      {err && (
        <div role="alert" ref={bringIntoView} className="mb-3 flex items-start gap-2 rounded-xl bg-[var(--danger-subtle)] p-3 text-sm text-[var(--on-surface)]">
          <AlertCircle className="mt-0.5 size-4 text-[var(--danger)]" />
          <span>{err}</span>
        </div>
      )}

      {createdSecret && (
        <div className="mb-4 rounded-2xl bg-[var(--status-review-bg)] p-4 text-[var(--on-surface)]">
          <div className="flex items-center gap-2 text-sm font-medium">
            <AlertCircle className="size-4 text-[var(--status-review-fg)]" />
            Save this HMAC key now — it won&apos;t be shown again.
          </div>
          <div className="mt-2 space-y-2 text-xs">
            <KV label="Slug" value={createdSecret.slug} onCopy={() => copy('slug', createdSecret.slug)} />
            <KV label="POST URL" value={`${API_URL}${createdSecret.post_url}`}
              onCopy={() => copy('URL', `${API_URL}${createdSecret.post_url}`)} />
            <KV label="HMAC key" value={createdSecret.hmacKey} onCopy={() => copy('HMAC key', createdSecret.hmacKey)} mono />
          </div>
          <button
            type="button"
            onClick={() => setCreatedSecret(null)}
            className="deft-btn deft-btn-secondary deft-btn-sm mt-3"
          >
            I&apos;ve saved it — dismiss
          </button>
        </div>
      )}

      {agent?.owner_left ? <AgentOwnerLeft agent={agent} onChanged={load} /> : !personalNote && (
        <section className="deft-soft-card p-4">
          <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">New webhook</div>
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Label (e.g. Stripe events)"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              className="deft-input flex-1"
            />
            <button
              type="button"
              onClick={create}
              disabled={locked || creating}
              className="deft-btn deft-btn-primary"
            >
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
              Create webhook
            </button>
          </div>
        </section>
      )}

      <section aria-label="Active webhooks" className="mt-5">
        <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">Active webhooks</div>
        {loading ? (
          <div className="flex items-center gap-2 deft-soft-card p-3 text-sm text-[var(--on-surface-variant)]">
            <Loader2 className="size-4 animate-spin" /> Loading…
          </div>
        ) : loadFailed && webhooks.length === 0 ? (
          <div className="deft-soft-card flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
            Could not load the webhooks.
            <button type="button" onClick={() => void load()} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
          </div>
        ) : active.length === 0 ? (
          <div className="rounded border border-dashed border-[var(--ghost-border)] p-5 text-center text-sm text-[var(--on-surface-variant)]">
            {ended.length > 0 ? 'No active webhooks.' : 'No webhooks yet.'}{!agent?.owner_left && !personalNote && ' Create one above.'}
          </div>
        ) : (
          <div className="space-y-2">
            {active.map((w) => (
              <div key={w.id} className="deft-soft-card p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium [overflow-wrap:anywhere]">{w.label ?? '(unlabeled)'}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] font-mono text-[var(--on-surface-variant)]">
                      <span className="break-all">{w.slug}</span>
                      <button
                        type="button"
                        onClick={() => copy('slug', w.slug)}
                        className="deft-icon-button"
                        aria-label="Copy slug"
                      >
                        <Copy className="size-3" />
                      </button>
                    </div>
                    <WebhookFacts webhook={w} />
                    {w.schedules && (
                      <p className="mt-1 text-xs text-[var(--on-surface)]">
                        {w.schedules === 'on' ? 'Calls start a schedule.' : 'Calls start nothing now: its schedule is not on.'}
                      </p>
                    )}
                  </div>
                  {!personalNote && (
                    <button
                      type="button"
                      onClick={() => setWebhookToRevoke(w)}
                      disabled={locked}
                      aria-label={`Revoke webhook ${w.label ?? w.slug}`}
                      className="deft-icon-button"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      {!loading && ended.length > 0 && (
        <section aria-label="Ended webhooks" className="mt-5">
          <div className="mb-2 text-xs font-medium text-[var(--on-surface-variant)]">Ended webhooks</div>
          <div className="space-y-2">
            {ended.map((w) => (
              <div key={w.id} className="deft-soft-card p-3">
                <div className="text-sm font-medium text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">{w.label ?? '(unlabeled)'}</div>
                <div className="mt-1 break-all font-mono text-[11px] text-[var(--on-surface-variant)]">{w.slug}</div>
                <WebhookFacts webhook={w} />
                <p className="mt-1 text-xs text-[var(--on-surface)]">It has ended. Its calls are refused.</p>
              </div>
            ))}
          </div>
        </section>
      )}
      </>)}
      {webhookToRevoke && (
        <ConfirmDialog
          danger
          title="Revoke webhook?"
          message={`External systems using "${webhookToRevoke.label ?? webhookToRevoke.slug}" will start getting 404.`}
          confirmLabel="Revoke webhook"
          onCancel={() => setWebhookToRevoke(null)}
          onConfirm={() => void revoke(webhookToRevoke.id)}
        />
      )}
    </div>
    </div>
  );
}

function WebhookFacts({ webhook }: { webhook: Webhook }) {
  return (
    <div className="mt-1 text-[11px] text-[var(--on-surface-variant)]">
      {webhook.fire_count} fires{webhook.last_fired_at ? ` · last ${new Date(webhook.last_fired_at).toLocaleString()}` : ' · never fired'} ·
      created {new Date(webhook.created_at).toLocaleDateString()}
    </div>
  );
}

function KV({ label, value, onCopy, mono }: { label: string; value: string; onCopy?: () => void; mono?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-2 sm:grid sm:grid-cols-12">
      <div className="w-full text-[var(--on-surface-variant)] sm:col-span-2">{label}</div>
      <div className={`min-w-0 flex-1 sm:col-span-9 rounded-[10px] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-2 py-1 ${mono ? 'font-mono' : ''} truncate`}>
        {value}
      </div>
      {onCopy && (
        <button type="button" onClick={onCopy} aria-label={`Copy ${label}`} className="deft-icon-button sm:col-span-1">
          <Copy className="size-3" />
        </button>
      )}
    </div>
  );
}
