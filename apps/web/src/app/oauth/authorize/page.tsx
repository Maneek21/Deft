'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Check, Eye, Loader2, Pencil, ShieldCheck, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { AuthAlert, AuthCard, AuthScreen, AuthWorkspace } from '@/components/auth-screen';
import { Checkbox } from '@/components/controls/checkbox';
import { OAUTH_REDIRECT_REFUSED, oauthRedirectTarget } from '@/lib/oauth-redirect-target';
import { APPROVAL_ACCESS_LABEL, accessPreset, accessSummary, appAccess, guestAppLabel, includedScopeHelp, isActionScope, narrowerChoices, readOnlyScopes, scopeGroups } from '@/lib/oauth-access-preset';

type Preview = {
  issuer: string;
  client: {
    client_id: string;
    client_name: string;
    client_uri: string | null;
    logo_uri: string | null;
  };
  /** What the server connects, from the session: a server from before this field leaves the three out. */
  workspace?: { id: string; name: string; logo_url: string | null } | null;
  person?: { id: string; name: string } | null;
  has_other_workspaces?: boolean;
  resource: string;
  scopes: string[];
  available_scopes: string[];
  scope_selection_mode: 'client-requested' | 'deft-choice';
  profile: string;
};

const SCOPE_LABELS: Record<string, string> = {
  'read:workspace': 'Read Drive documents you can open, including your private Drive documents, plus people, projects, receipts, inbox and activity. Read visible calendar event details, including descriptions and links, even without read:calendar.',
  'read:wiki': 'Read accessible wiki pages, including company, channel and personal memory',
  'read:tasks': 'Tasks, comments, progress, and workload',
  'read:messages': 'Visible spaces, threads, unread work, and search',
  'read:calendar': 'Native and subscribed calendar context',
  'read:modules': 'Read App records you can access',
  'read:apps': 'List and inspect App actions. Inspecting actions for specific records also needs read:modules.',
  'invoke:apps': 'Run record actions with read:modules, propose batches for review with App action discovery or cancel unsent work in your batches with App run access.',
  'read:app-runs': 'Read authorized App runs, results and your own batch status.',
  'write:tasks': 'Create, update and comment on tasks, including bulk updates',
  'write:messages': 'Post messages into spaces and DMs you can access',
  'write:wiki': 'Create and update wiki pages and save workspace memory. Guests cannot save workspace memory.',
  'write:calendar': 'Create, update, and cancel native calendar events',
  'write:modules': 'Create, update and archive App records. Bulk creation needs approval in Deft.',
  'write:workspace': 'Create, edit and trash Drive documents (edits may become suggestions), manage inbox and projects, approve or reject pending agent actions (approval_approve / approval_reject), and change agent employee states.',
  'approve:actions': APPROVAL_ACCESS_LABEL,
  offline_access: 'Include offline_access in the permissions sent to the app. Clearing this box does not prevent renewal.',
};

export default function OAuthAuthorizePage() {
  return (
    <Suspense>
      <OAuthAuthorizeContent />
    </Suspense>
  );
}

function OAuthAuthorizeContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, loading } = useAuth();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [chosenScopes, setSelectedScopes] = useState<string[]>([]);
  const guest = user?.role !== 'owner' && user?.role !== 'admin' && user?.role !== 'member';
  const selectable = (scope: string) => !guest || scope !== 'approve:actions';
  const selectedScopes = chosenScopes.filter(selectable);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const authorizeParams = useMemo(() => {
    const params: Record<string, string> = {};
    for (const key of ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource']) {
      const value = searchParams.get(key);
      if (value) params[key] = value;
    }
    return params;
  }, [searchParams]);

  useEffect(() => {
    if (loading) return;
    if (!user) {
      sessionStorage.setItem('deft-redirect-after-login', `${window.location.pathname}${window.location.search}`);
      // `from=oauth` keeps a reload of the sign-in page inside an outside
      // client's pop-up without COOP (next.config.ts), so its opener survives.
      router.replace('/login?from=oauth');
    }
  }, [loading, router, user]);

  const loadPreview = useCallback(async (isCancelled: () => boolean = () => false) => {
    const query = new URLSearchParams(authorizeParams).toString();
    const res = await api.get(`/api/oauth/authorize/preview?${query}`);
    if (isCancelled()) return;
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setError(body.error_description ?? body.error ?? `Authorization preview failed: ${res.status}`);
      return;
    }
    const nextPreview = await res.json() as Preview;
    if (isCancelled()) return;
    setPreview(nextPreview);
    setSelectedScopes(nextPreview.scopes);
  }, [authorizeParams]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    setError(null);
    loadPreview(() => cancelled).catch((err) => {
      if (!cancelled) setError((err as Error).message);
    });
    return () => { cancelled = true; };
  }, [loadPreview, user]);

  async function approve() {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post('/api/oauth/authorize', {
        ...authorizeParams,
        scope: selectedScopes.join(' '),
        // The server refuses when its session is no longer the one shown here.
        shown_workspace_id: preview?.workspace?.id,
        shown_user_id: preview?.person?.id,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // Another window switched the session: show what it is now, and let the person choose again.
        if (body.code === 'SESSION_CHANGED') await loadPreview();
        throw new Error(body.error_description ?? body.error ?? `Authorization failed: ${res.status}`);
      }
      const body = await res.json();
      if (!body.redirect_to) throw new Error('Authorization did not return a redirect');
      const target = oauthRedirectTarget(body.redirect_to);
      if (!target) throw new Error(OAUTH_REDIRECT_REFUSED);
      window.location.href = target;
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function deny() {
    const redirectUri = authorizeParams.redirect_uri;
    if (!redirectUri) {
      // A full load: this page has no COOP (it may be an outside client's
      // pop-up), and the app must not continue in this document.
      window.location.replace('/settings/mcp-access');
      return;
    }
    const target = oauthRedirectTarget(redirectUri);
    if (!target) {
      setError(OAUTH_REDIRECT_REFUSED);
      return;
    }
    const url = new URL(target);
    url.searchParams.set('error', 'access_denied');
    url.searchParams.set('error_description', 'The user denied Deft access');
    if (preview?.issuer) url.searchParams.set('iss', preview.issuer);
    if (authorizeParams.state) url.searchParams.set('state', authorizeParams.state);
    window.location.href = url.toString();
  }

  function toggleScope(scope: string) {
    setSelectedScopes((current) => current.includes(scope)
      ? current.filter((item) => item !== scope)
      : [...current, scope]);
  }

  const requested = preview?.available_scopes ?? preview?.scopes ?? [];
  const availableScopes = requested.filter(selectable);
  const groups = scopeGroups(requested);
  const canWriteTasks = selectedScopes.includes('write:tasks');
  const canWriteMessages = selectedScopes.includes('write:messages');
  const canWriteWiki = selectedScopes.includes('write:wiki');
  const canWriteCalendar = selectedScopes.includes('write:calendar');
  const canWriteModules = selectedScopes.includes('write:modules');
  const canWriteWorkspace = selectedScopes.includes('write:workspace');
  const approvalsIncluded = canWriteWorkspace && !guest;
  // Keep the independent choice for when write is turned off. Only the
  // selected scopes go to the server, which already accepts write for decisions.
  const checkedScopes = approvalsIncluded && availableScopes.includes('approve:actions') && !selectedScopes.includes('approve:actions')
    ? [...selectedScopes, 'approve:actions']
    : selectedScopes;
  const checkedInGroup = (scopes: string[]) => scopes.filter((scope) => checkedScopes.includes(scope)).length;
  const apps = appAccess(selectedScopes, guest, availableScopes);
  const canApproveActions = apps.effective.includes('approve:actions');
  const scopeLabel = (scope: string) => (guest ? guestAppLabel(scope) : undefined) ?? SCOPE_LABELS[scope] ?? scope;
  // A permission the page has no words for is listed by its name.
  const otherActions = selectedScopes.filter((scope) => isActionScope(scope) && !(scope in SCOPE_LABELS));
  const hasResourceScope = selectedScopes.some((scope) => scope !== 'offline_access');
  const hasWriteAccess = apps.effective.some(isActionScope);
  const unavailableRequest = guest && (chosenScopes.includes('approve:actions') || !availableScopes.length);
  const inactiveOnly = (hasResourceScope || unavailableRequest) && !apps.effective.some(scope => scope !== 'offline_access');
  const canSubmit = hasResourceScope && !(guest && inactiveOnly);
  const accessLabel = inactiveOnly && guest ? 'Unavailable for guests' : hasWriteAccess || inactiveOnly ? 'Workspace helper access' : hasResourceScope ? 'Knowledge access' : 'No access chosen';
  const preset = accessPreset(checkedScopes, availableScopes);
  const choices = narrowerChoices(selectedScopes);

  return (
    <AuthScreen width="xl" align="top">
      <AuthCard>
        {/* First, so it stays where it is while the request is checked. */}
        <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
          Connect Deft to {preview?.client.client_name ?? 'this AI app'}?
        </h1>

        {preview?.workspace && (
          <div className="flex flex-col gap-2">
            <AuthWorkspace name={preview.workspace.name} logoUrl={preview.workspace.logo_url} person={preview.person?.name} />
            {preview.has_other_workspaces && (
              <p className="text-[13px] leading-[18px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                You belong to more than one workspace. This connects only {preview.workspace.name}. To connect another one, cancel, open Deft in that workspace, then start again from the app.
              </p>
            )}
          </div>
        )}

        {/* Nothing is said about access until the request is known. */}
        {preview && (
          <div className="flex flex-col gap-2">
            <span className="deft-chip self-start">
              <ShieldCheck size={14} /> {inactiveOnly && !guest && 'Requested '}{accessLabel}
            </span>
            <p className="text-[14px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
              {inactiveOnly
                ? guest ? 'These selections provide no access for your current role.' : 'The selected App permissions cannot be used on their own.'
                : accessSummary(apps.effective, user?.email ?? 'your Deft user')}
              {' '}Ask for updates each time. Guests cannot create projects or use App records. Only owners and admins can pause agents.
            </p>
          </div>
        )}

        {!preview && error && (
          <>
            <AuthAlert role="alert">{error}</AuthAlert>
            {/* A full load, like Cancel: this page may be an outside app's pop-up, and Deft must not continue in it. */}
            <button type="button" onClick={() => window.location.replace('/settings/mcp-access')} className="deft-btn deft-btn-primary w-full">
              Back to Deft
            </button>
          </>
        )}

        {!preview && !error && (
          <div className="flex items-center gap-2 text-[13px] text-[var(--on-surface-variant)]">
            <Loader2 size={16} className="animate-spin" /> Checking connector request...
          </div>
        )}

        {preview && (
          <>
            <section className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-4">
              <h2 className="deft-section-title text-[var(--on-surface)]">Choose access</h2>
              <p className="mt-1 text-[12px] leading-4 text-[var(--on-surface-variant)]">Turn off anything this connection does not need. You can revoke it later from Settings → Personal AI connections.</p>
              <p className="mt-2 text-[12px] leading-4 text-[var(--on-surface)]">{checkedScopes.length} of {availableScopes.length} {availableScopes.length === 1 ? 'permission' : 'permissions'} on</p>
              {/* Two equal columns: neither choice moves when one is marked, though its words get heavier. */}
              <div className="mt-2 grid w-full grid-cols-2 gap-2 sm:w-80">
                <button type="button" onClick={() => setSelectedScopes(readOnlyScopes(availableScopes))} className="deft-pill" data-active={preset.readOnly} aria-pressed={preset.readOnly}>Read only</button>
                <button type="button" onClick={() => setSelectedScopes(availableScopes)} className="deft-pill" data-active={preset.all} aria-pressed={preset.all}>
                  {preview.scope_selection_mode === 'deft-choice' ? 'Full workspace' : 'Requested access'}
                </button>
              </div>
              {preview.scope_selection_mode === 'deft-choice' && (
                <div className="mt-4 rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container)] p-3 text-[12px] leading-relaxed text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                  <strong className="text-[var(--on-surface)]">{preview.client.client_name} lets you choose permissions here.</strong>{' '}
                  When the app requests no permissions, Deft starts read-only. Your plan and workspace rules still apply.
                </div>
              )}
              {choices.length > 0 && (
                <div className="mt-4">
                  <p className="text-sm">Keep only the checked permissions for one area</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {choices.map(({ area, scopes }) => (
                      <button key={area} type="button" className="deft-pill min-h-11" onClick={() => setSelectedScopes(scopes)}>
                        {area}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="mt-4 flex flex-col gap-4">
                <ScopeGroup id="scopes-change" icon={<Pencil size={16} aria-hidden="true" />} title="Can change" help="The app can do these things as you."
                  on={checkedInGroup(groups.actions)} total={groups.actions.length} changes>
                  {groups.actions.length > 0 ? groups.actions.map((scope) => (
                    <ScopeBox key={scope} title={scope} body={scopeLabel(scope)} checked={checkedScopes.includes(scope)}
                      disabled={!selectable(scope)} included={includedScopeHelp(scope, selectedScopes, guest)} onChange={() => toggleScope(scope)} />
                  )) : (
                    <p className="text-[12px] text-[var(--on-surface-variant)]">This app requested read-only access. No write permission will be granted.</p>
                  )}
                </ScopeGroup>
                <ScopeGroup id="scopes-read" icon={<Eye size={16} aria-hidden="true" />} title="Can only read" help="The app can look at these and change nothing."
                  on={checkedInGroup(groups.read)} total={groups.read.length}>
                  {groups.read.map((scope) => (
                    <ScopeBox key={scope} title={scope} body={scopeLabel(scope)} checked={selectedScopes.includes(scope)} onChange={() => toggleScope(scope)} />
                  ))}
                </ScopeGroup>
              </div>
              {groups.session.map((scope) => (
                <div key={scope} className="mt-4">
                  <ScopeBox title="Offline access request" body={SCOPE_LABELS[scope]!} checked={selectedScopes.includes(scope)} onChange={() => toggleScope(scope)} />
                </div>
              ))}
              <p className="mt-3 text-sm">The app can renew this connection even without offline_access. Revoke it in Personal AI connections to stop access.</p>
              {apps.warning && (
                <p role="status" className="mt-3 text-sm">
                  {apps.warning}
                </p>
              )}
              {apps.reads.map(detail => <p key={detail} className="mt-3 text-sm">{detail}</p>)}
            </section>

            <section className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-4">
              <h2 className="deft-section-title text-[var(--on-surface)]">
                {hasWriteAccess ? 'What this app can do' : 'This app cannot'}
              </h2>
              <ul className="mt-3 space-y-2 text-[14px] text-[var(--on-surface)]">
                {hasWriteAccess ? (
                  <>
                    {canWriteTasks ? (
                      <>
                        <Can>Create tasks in projects you can access</Can>
                        <Can>Comment on visible tasks</Can>
                        <Can>Change visible task fields and status, including bulk updates</Can>
                      </>
                    ) : (
                      <Cannot>Create or update tasks</Cannot>
                    )}
                    {canWriteMessages ? (
                      <Can>Post messages in spaces you can access</Can>
                    ) : (
                      <Cannot>Post chat messages</Cannot>
                    )}
                    {canWriteWiki ? (
                      <Can>Create and update wiki pages within your role. Guests cannot save workspace memory.</Can>
                    ) : (
                      <Cannot>Edit wiki pages</Cannot>
                    )}
                    {canWriteCalendar && (
                      <Can>Manage your native Deft calendar events</Can>
                    )}
                    {canWriteModules ? (
                      user?.role === 'guest' ? (
                        <Cannot>Use App records as a guest</Cannot>
                      ) : (
                        <Can>Create, update and archive App records. Bulk record creation needs approval in Deft.</Can>
                      )
                    ) : (
                      <Cannot>Edit app records</Cannot>
                    )}
                    {canWriteWorkspace && (
                      <Can>{guest ? scopeLabel('write:workspace') : 'Create, edit and trash Drive documents. Edits may become suggestions. Manage inbox, approvals, projects and agents within your role.'}</Can>
                    )}
                    {canApproveActions && !canWriteWorkspace && (
                      <Can>{APPROVAL_ACCESS_LABEL}</Can>
                    )}
                    {apps.writes.map(detail => <Can key={detail}>{detail}</Can>)}
                    {!apps.canInvoke && <Cannot>Run App actions on records</Cannot>}
                    {otherActions.map((scope) => <Can key={scope}>{scope}</Can>)}
                  </>
                ) : (
                  <>
                    <Cannot>Create or update tasks</Cannot>
                    <Cannot>Post messages</Cannot>
                    <Cannot>Edit wiki pages</Cannot>
                    <Cannot>Edit app records</Cannot>
                    <Cannot>Run App actions on records</Cannot>
                    <Cannot>Access private spaces you are not part of</Cannot>
                  </>
                )}
              </ul>
            </section>

            <div className="flex flex-wrap gap-1.5">
              {checkedScopes.map((scope) => (
                <span key={scope} className="deft-chip">
                  {scope}
                </span>
              ))}
            </div>

            {preview.workspace && (
              <p id="connect-target" className="text-[14px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                This connects {preview.client.client_name} to <strong className="text-[var(--on-surface)]">{preview.workspace.name}</strong>{preview.person && ` as ${preview.person.name}`}.
              </p>
            )}

            {/* Beside the button that was pressed: the card is long. */}
            {error && <AuthAlert role="alert">{error}</AuthAlert>}

            <div className="grid grid-cols-2 gap-3">
              <button type="button" onClick={deny} className="deft-btn deft-btn-secondary">
                Cancel
              </button>
              <button type="button" disabled={busy || !canSubmit} aria-busy={busy} aria-describedby={preview.workspace ? 'connect-target' : undefined} onClick={approve} className="deft-btn deft-btn-primary">
                Allow access
              </button>
            </div>
          </>
        )}
      </AuthCard>
    </AuthScreen>
  );
}

/** Permissions of one kind, under a heading that counts the ticked ones. */
function ScopeGroup({ id, icon, title, help, on, total, changes = false, children }: {
  id: string; icon: React.ReactNode; title: string; help: string; on: number; total: number; changes?: boolean; children: React.ReactNode;
}) {
  return (
    <div role="group" aria-labelledby={id} className={`rounded-xl border p-3 ${changes ? 'border-[var(--input-border)]' : 'border-[var(--ghost-border)]'}`}>
      <h3 id={id} className="flex items-center gap-2 text-[14px] font-semibold text-[var(--on-surface)]">
        {icon}<span>{title}: {on}{on < total && ` of ${total}`}</span>
      </h3>
      <p className="mt-1 text-[12px] leading-4 text-[var(--on-surface-variant)]">{help}</p>
      <div className="mt-2 space-y-2">{children}</div>
    </div>
  );
}

/** One permission with its tick box: the whole row ticks it. */
function ScopeBox({ title, body, checked, disabled, included, onChange }: {
  title: string; body: string; checked: boolean; disabled?: boolean; included?: string; onChange: () => void;
}) {
  return (
    <Checkbox
      checked={checked}
      disabled={disabled || !!included}
      onChange={onChange}
      className="min-h-11 w-full items-start! justify-start! rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container)] p-2.5 text-left opacity-100!"
      label={<span className="min-w-0 text-[12px] leading-relaxed text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
        <strong className="text-[var(--on-surface)]">{title}</strong><br />{body}
        {included && <span className="mt-1 block font-medium text-[var(--on-surface)]">{included}</span>}
      </span>}
    />
  );
}

function Can({ children }: { children: React.ReactNode }) {
  return <li className="flex gap-2"><Check size={16} aria-hidden="true" className="mt-0.5 flex-shrink-0 text-[var(--status-done-fg)]" /> {children}</li>;
}

function Cannot({ children }: { children: React.ReactNode }) {
  // The mark is for the eye; the word is for a screen reader, which would otherwise read a denied action as allowed.
  return <li className="flex gap-2"><X size={16} aria-hidden="true" className="mt-0.5 flex-shrink-0 text-[var(--danger)]" /> <span><span className="sr-only">Cannot: </span>{children}</span></li>;
}
