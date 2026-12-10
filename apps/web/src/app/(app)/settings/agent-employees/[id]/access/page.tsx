/**
 * "What this employee can do" (167 HOOKS H2): everything its trust level
 * allows, or "Post messages only" into the channels ticked here. Owners and
 * admins change it; everyone else sees it read-only. The API checks every
 * save again.
 */
'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { AlertCircle, Loader2, ShieldCheck } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { canManageAgent, OWNER_ONLY_AGENT_NOTE, type AgentManagement } from '@/lib/agent-management';
import { accessModeOf, accessSaveBody, fetchChannelChoices, type AccessMode, type ChannelChoice } from '@/lib/agent-posting-only';
import { EmployeeAccessForm } from '@/components/agent-employee-access-form';

type Employee = {
  id: string;
  name: string;
  disabled_tools: string[] | null;
  space_ids: string[] | null;
  management?: AgentManagement;
};

export default function EmployeeAccessPage() {
  const params = useParams();
  const router = useRouter();
  const { user } = useAuth();
  const employeeId = String(params?.id ?? '');
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [channels, setChannels] = useState<ChannelChoice[]>([]);
  const [mode, setMode] = useState<AccessMode>('everything');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [channelsFailed, setChannelsFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await api.fetch(`/api/agent-employees/${employeeId}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const row = (await res.json()) as Employee;
      setEmployee(row);
      setMode(accessModeOf(row.disabled_tools));
      setSelected(new Set(row.space_ids ?? []));
      if (isAdmin) {
        try {
          setChannels(await fetchChannelChoices((path) => api.fetch(path)));
          setChannelsFailed(false);
        } catch (e) {
          // Without the full list a save could drop channels, so it can't be saved.
          setChannelsFailed(true);
          setErr((e as Error).message);
        }
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [employeeId, isAdmin]);

  useEffect(() => { void load(); }, [load]);

  const canManage = isAdmin && canManageAgent(employee?.management);
  const canEdit = canManage && !channelsFailed;
  const readOnlyNote = isAdmin && employee && !canManageAgent(employee.management)
    ? OWNER_ONLY_AGENT_NOTE
    : canManage && channelsFailed ? "This can't be changed until the channel list loads." : undefined;
  const visibleIds = useMemo(() => new Set(channels.map((channel) => channel.id)), [channels]);
  const hiddenListedCount = canEdit ? [...selected].filter((id) => !visibleIds.has(id)).length : 0;

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const save = async () => {
    setSaving(true);
    setErr(null);
    setSaved(false);
    try {
      const ticked = [...selected].filter((id) => visibleIds.has(id));
      const res = await api.put(`/api/agent-employees/${employeeId}`, accessSaveBody(mode, ticked));
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      setSaved(true);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-4xl p-6">
        <div className="mb-4">
          <button type="button" onClick={() => router.push('/settings/agent')} className="text-xs text-muted-foreground hover:underline">
            ← Back to agents
          </button>
          <h1 className="mt-2 flex items-center gap-2 text-2xl font-semibold">
            <ShieldCheck className="size-5" /> What this employee can do
          </h1>
          {employee && <p className="text-sm text-muted-foreground">{employee.name}</p>}
        </div>
        {err && (
          <div className="mb-3 flex items-start gap-2 rounded border border-destructive/30 bg-destructive/10 p-3 text-sm">
            <AlertCircle className="mt-0.5 size-4 text-destructive" />
            <span>{err}</span>
          </div>
        )}
        {saved && <div role="status" className="mb-3 rounded bg-accent/60 px-3 py-1.5 text-xs">Saved.</div>}
        {loading || !employee ? (
          <div className="flex items-center gap-2 rounded border border-border bg-card p-3 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading…
          </div>
        ) : (
          <EmployeeAccessForm
            employeeName={employee.name}
            canEdit={canEdit}
            mode={mode}
            channels={channels}
            selected={selected}
            hiddenListedCount={hiddenListedCount}
            readOnlyNote={readOnlyNote}
            saving={saving}
            onModeChange={setMode}
            onToggleChannel={toggle}
            onSave={save}
          />
        )}
      </div>
    </div>
  );
}
