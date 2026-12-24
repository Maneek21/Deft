'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { bringIntoView, read, type Answer } from '@/lib/settings-request';
import { browserZone, currentZoneName, zoneLabel } from '@/lib/time-zones';
import { workspaceLogoCopy, WORKSPACE_LOGO_TYPES } from '@/lib/workspace-logo-image';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { TimeZonePicker, ZoneTime } from '@/components/time-zone-picker';
import { useToast } from '@/components/toast';
import { WorkspaceLogo } from '@/components/workspace-logo';
import { YourDataSwitch } from '@/components/your-data-switch';
import { Logo } from '@/components/brand/logo';

type Workspace = {
  id: string;
  name: string;
  logo_url: string | null;
  timezone: string;
  /** False while nobody has changed the zone from the UTC a workspace starts with. */
  timezone_chosen: boolean;
};
type Part = 'name' | 'logo' | 'timezone';

export default function WorkspaceSettingsPage() {
  const { user, org, updateOrg } = useAuth();
  const toast = useToast();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const [name, setName] = useState('');
  const [zone, setZone] = useState('UTC');
  // One change at a time, and one message, beside what it is about.
  const [busy, setBusy] = useState<Part | null>(null);
  const [error, setError] = useState<{ part: Part; reason: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    setFailed(null);
    const answer = await read<Workspace>(api.get('/api/workspace'));
    if (!answer.ok) {
      setFailed({ refused: answer.refused });
      return;
    }
    setWorkspace(answer.data);
    setName(answer.data.name);
    setZone(currentZoneName(answer.data.timezone));
  }, []);
  useEffect(() => { void load(); }, [load]);

  // The name and logo as everybody sees them, also when another person changes them meanwhile.
  const shownName = org?.name ?? workspace?.name ?? '';
  const logoUrl = org ? org.logo_url ?? null : workspace?.logo_url ?? null;

  const change = async (part: Part, request: () => Promise<Answer<Workspace>>, done: string) => {
    setBusy(part);
    setError(null);
    const answer = await request();
    setBusy(null);
    if (!answer.ok) {
      setError({ part, reason: answer.reason });
      return;
    }
    setWorkspace(answer.data);
    // What is still being typed in the other field stays.
    if (part === 'name') setName(answer.data.name);
    if (part === 'timezone') setZone(currentZoneName(answer.data.timezone));
    updateOrg(answer.data, org);
    toast({ message: done, once: 'workspace-settings' });
  };
  const saveZone = (timezone: string, done = 'Time zone saved') => change('timezone', () => read(api.patch('/api/workspace', { timezone })), done);
  // The offer goes with its buttons, so the keyboard moves on to the field below.
  const takeOffer = async (timezone: string, done?: string) => {
    await saveZone(timezone, done);
    if (document.activeElement === document.body) document.getElementById('workspace-zone')?.focus();
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    await change('logo', async () => {
      let copy: File;
      try {
        copy = await workspaceLogoCopy(file);
      } catch (reason) {
        return { ok: false, refused: false, reason: reason instanceof Error ? reason.message : 'Could not read that image.' };
      }
      return read(api.upload('/api/workspace/logo', copy));
    }, 'Logo saved');
  };

  const problem = (part: Part) => error?.part === part && (
    <p role="alert" ref={bringIntoView} className="mt-3 text-[13px] text-[var(--danger)] [overflow-wrap:anywhere]">{error.reason}</p>
  );
  // The person's own zone; UTC on an account means it was never chosen.
  const own = user?.timezone && user.timezone !== 'UTC' ? currentZoneName(user.timezone) : browserZone();
  const offer = workspace && !workspace.timezone_chosen && own !== 'UTC' ? own : null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b border-[var(--border)] pb-6">
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Workspace</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6 text-[var(--on-surface-variant)]">The name, logo and time zone everybody here shares.</p>
        </div>

        {failed ? <LoadFailed what="the workspace settings" refused={failed.refused} onRetry={failed.refused ? undefined : () => void load()} />
          : !workspace ? <p role="status" className="py-8 text-center text-[13px] text-[var(--on-surface-variant)]">Loading workspace settings…</p>
            : (
              <div className="space-y-5">
                <section className="deft-soft-card p-5" aria-labelledby="workspace-name-title">
                  <h2 id="workspace-name-title" className="deft-section-title">Name</h2>
                  <form className="mt-3" onSubmit={(event) => {
                    event.preventDefault();
                    void change('name', () => read(api.patch('/api/workspace', { name })), 'Name saved');
                  }}>
                    <label htmlFor="workspace-name" className="deft-label mb-1.5 block">Workspace name</label>
                    <div className="flex flex-wrap items-center gap-2">
                      <input id="workspace-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="organization"
                        aria-describedby="workspace-name-help" className="deft-input min-w-0 flex-1 basis-56" />
                      <button type="submit" disabled={busy !== null || !name.trim() || name.trim() === shownName} aria-busy={busy === 'name'} className="deft-btn deft-btn-primary">Save name</button>
                    </div>
                    <p id="workspace-name-help" className="mt-2 text-[12px] text-[var(--on-surface-variant)]">Up to 80 characters. The address of your workspace stays the same.</p>
                    {problem('name')}
                  </form>
                </section>

                <section className="deft-soft-card p-5" aria-labelledby="workspace-logo-title">
                  <h2 id="workspace-logo-title" className="deft-section-title">Logo</h2>
                  <div className="mt-3 flex flex-wrap items-center gap-4">
                    {logoUrl
                      ? <WorkspaceLogo name={shownName} logoUrl={logoUrl} size={64} alt="Workspace logo" />
                      : <span className="flex h-16 w-16 flex-shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-container-low)]"><Logo variant="icon" className="h-9 w-auto" /></span>}
                    <div className="min-w-0 flex-1 basis-56">
                      <input ref={fileRef} type="file" accept={WORKSPACE_LOGO_TYPES.join(',')} className="hidden" aria-label="Logo file"
                        onChange={(event) => {
                          void upload(event.target.files?.[0]);
                          // The same file can be chosen again.
                          event.target.value = '';
                        }} />
                      <div className="flex flex-wrap gap-2">
                        <button ref={uploadRef} type="button" onClick={() => fileRef.current?.click()} disabled={busy !== null} aria-busy={busy === 'logo'} className="deft-btn deft-btn-secondary">
                          {logoUrl ? 'Replace logo' : 'Upload logo'}
                        </button>
                        {logoUrl && <button type="button" onClick={() => setRemoving(true)} disabled={busy !== null} className="deft-btn deft-btn-secondary">Remove logo</button>}
                      </div>
                      <p className="mt-2 text-[12px] text-[var(--on-surface-variant)]">PNG, JPEG or WebP, up to 2 MB. Shown in a square in the sidebar and on invitations.</p>
                    </div>
                  </div>
                  {problem('logo')}
                </section>

                <section className="deft-soft-card p-5" aria-labelledby="workspace-zone-title">
                  <h2 id="workspace-zone-title" className="deft-section-title">Time zone</h2>
                  {offer && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-[10px] bg-[var(--surface-container-low)] p-3">
                      <p className="min-w-0 flex-1 basis-56 text-[13px] text-[var(--on-surface)]">This workspace still uses UTC. Your time zone is {zoneLabel(offer)}.</p>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" onClick={() => void takeOffer(offer)} disabled={busy !== null} className="deft-btn deft-btn-secondary whitespace-normal">Use {zoneLabel(offer)}</button>
                        <button type="button" onClick={() => void takeOffer('UTC', 'Time zone stays UTC')} disabled={busy !== null} className="deft-btn deft-btn-secondary">Keep UTC</button>
                      </div>
                    </div>
                  )}
                  <form className="mt-3" onSubmit={(event) => { event.preventDefault(); void saveZone(zone); }}>
                    <label htmlFor="workspace-zone" className="deft-label mb-1.5 block">Workspace time zone</label>
                    <div className="flex flex-wrap items-start gap-2">
                      <div className="min-w-0 flex-1 basis-56"><TimeZonePicker id="workspace-zone" value={zone} onChange={setZone} disabled={busy === 'timezone'} describedBy="workspace-zone-help" /></div>
                      <span className="flex min-h-10 items-center"><button type="submit" disabled={busy !== null || zone === currentZoneName(workspace.timezone)} aria-busy={busy === 'timezone'} className="deft-btn deft-btn-primary">Save time zone</button></span>
                    </div>
                    <p id="workspace-zone-help" className="mt-2 text-[12px] leading-5 text-[var(--on-surface-variant)]">
                      The time there is <ZoneTime zone={zone} />. The daily standup is posted at 09:00 in this time zone. Meeting notes and agents use its dates. Each person keeps their own time zone in Profile.
                    </p>
                    {problem('timezone')}
                  </form>
                </section>

                <YourDataSwitch />
              </div>
            )}

        {removing && (
          <ConfirmDialog
            danger
            title="Remove the logo?"
            message="Deft’s logo is shown in its place."
            confirmLabel="Remove logo"
            returnFocusRef={uploadRef}
            onCancel={() => setRemoving(false)}
            onConfirm={() => {
              setRemoving(false);
              void change('logo', () => read(api.delete('/api/workspace/logo')), 'Logo removed');
            }}
          />
        )}
      </div>
    </div>
  );
}
