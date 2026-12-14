'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Check, Loader2, ShieldCheck, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { AuthAlert, AuthCard, AuthScreen } from '@/components/auth-screen';
import { Checkbox } from '@/components/controls/checkbox';
import { OAUTH_REDIRECT_REFUSED, oauthRedirectTarget } from '@/lib/oauth-redirect-target';
import { accessPreset, isActionScope, readOnlyScopes, scopeGroups } from '@/lib/oauth-access-preset';

type Preview = {
  issuer: string;
  client: {
    client_id: string;
    client_name: string;
    client_uri: string | null;
    logo_uri: string | null;
  };
  resource: string;
  scopes: string[];
  available_scopes: string[];
  scope_selection_mode: 'client-requested' | 'deft-choice';
  profile: string;
};

const SCOPE_LABELS: Record<string, string> = {
  'read:workspace': 'Workspace map, people, projects, receipts, and activity',
  'read:wiki': 'Company, channel, and personal knowledge',
  'read:tasks': 'Tasks, comments, progress, and workload',
  'read:messages': 'Visible spaces, threads, unread work, and search',
  'read:calendar': 'Native and subscribed calendar context',
  'read:modules': 'All enabled workspace Apps and their records (read only)',
  'read:apps': 'Installed App identities, reviewed grants, bindings, and health',
  'invoke:apps': 'Discover, prepare, and invoke reviewed App actions as you',
  'read:app-runs': 'Inspect authorized App Run status, safe previews, and retained results',
  'write:tasks': 'Create, update, transition, and comment on tasks',
  'write:messages': 'Post messages into spaces and DMs you can access',
  'write:wiki': 'Create and update wiki knowledge',
  'write:calendar': 'Create, update, and cancel native calendar events',
  'write:modules': 'Create, update, and archive records in apps that are on',
  'write:workspace': 'Manage notes, inbox, approvals, projects, and agent operations',
  offline_access: 'Keep this connector signed in by allowing secure refresh-token rotation',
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
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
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

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    (async () => {
      setError(null);
      const query = new URLSearchParams(authorizeParams).toString();
      const res = await api.get(`/api/oauth/authorize/preview?${query}`);
      if (cancelled) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error_description ?? body.error ?? `Authorization preview failed: ${res.status}`);
        return;
      }
      const nextPreview = await res.json() as Preview;
      setPreview(nextPreview);
      setSelectedScopes(nextPreview.scopes);
    })().catch((err) => {
      if (!cancelled) setError((err as Error).message);
    });
    return () => { cancelled = true; };
  }, [authorizeParams, user]);

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post('/api/oauth/authorize', {
        ...authorizeParams,
        scope: selectedScopes.join(' '),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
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

  const availableScopes = preview?.available_scopes ?? preview?.scopes ?? [];
  const groups = scopeGroups(availableScopes);
  const canWriteTasks = selectedScopes.includes('write:tasks');
  const canWriteMessages = selectedScopes.includes('write:messages');
  const canWriteWiki = selectedScopes.includes('write:wiki');
  const canWriteCalendar = selectedScopes.includes('write:calendar');
  const canWriteModules = selectedScopes.includes('write:modules');
  const canWriteWorkspace = selectedScopes.includes('write:workspace');
  const canInvokeApps = selectedScopes.includes('invoke:apps');
  // A permission the page has no words for is listed by its name.
  const otherActions = selectedScopes.filter((scope) => isActionScope(scope) && !(scope in SCOPE_LABELS));
  const hasResourceScope = selectedScopes.some((scope) => scope !== 'offline_access');
  const hasWriteAccess = selectedScopes.some(isActionScope);
  const accessLabel = hasWriteAccess ? 'Workspace helper access' : 'Knowledge access';
  const preset = accessPreset(selectedScopes, availableScopes);

  return (
    <AuthScreen width="xl">
      <AuthCard>
        {/* First, so it stays where it is while the request is checked. */}
        <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
          Connect Deft to {preview?.client.client_name ?? 'this AI app'}?
        </h1>

        {/* Nothing is said about access until the request is known. */}
        {preview && (
          <div className="flex flex-col gap-2">
            <span className="deft-chip self-start">
              <ShieldCheck size={14} /> {accessLabel}
            </span>
            <p className="text-[14px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
              {hasWriteAccess
                ? `This connector acts as ${user?.email ?? 'your Deft user'} and can read your accessible workspace context plus perform the approved write actions shown below.`
                : `This read-only connector acts as ${user?.email ?? 'your Deft user'} and can only see Deft data your account can access.`}
            </p>
          </div>
        )}

        {error && <AuthAlert role="alert">{error}</AuthAlert>}

        {!preview && error && (
          // A full load, like Cancel: this page may be an outside app's pop-up, and Deft must not continue in it.
          <button type="button" onClick={() => window.location.replace('/settings/mcp-access')} className="deft-btn deft-btn-primary w-full">
            Back to Deft
          </button>
        )}

        {!preview && !error && (
          <div className="flex items-center gap-2 text-[13px] text-[var(--on-surface-variant)]">
            <Loader2 size={16} className="animate-spin" /> Checking connector request...
          </div>
        )}

        {preview && (
          <>
            <section className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="deft-section-title text-[var(--on-surface)]">Choose access</h2>
                  <p className="mt-1 text-[12px] leading-4 text-[var(--on-surface-variant)]">Turn off anything this connection does not need. You can revoke it later from Settings → Personal AI connections.</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {!preset.readOnly && !preset.all && (
                    <span className="text-[12px] text-[var(--on-surface-variant)]">Your own choice: {selectedScopes.length} of {availableScopes.length}</span>
                  )}
                  <button type="button" onClick={() => setSelectedScopes(readOnlyScopes(availableScopes))} className="deft-pill" data-active={preset.readOnly} aria-pressed={preset.readOnly}>Read only</button>
                  <button type="button" onClick={() => setSelectedScopes(availableScopes)} className="deft-pill" data-active={preset.all} aria-pressed={preset.all}>
                    {preview.scope_selection_mode === 'deft-choice' ? 'Full workspace' : 'Requested access'}
                  </button>
                </div>
              </div>
              {preview.scope_selection_mode === 'deft-choice' && (
                <div className="mt-4 rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container)] p-3 text-[12px] leading-relaxed text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                  <strong className="text-[var(--on-surface)]">{preview.client.client_name} did not specify OAuth permissions.</strong>{' '}
                  Deft started this connection in read-only mode. You can explicitly add write access below, but the AI app may still limit write actions based on its plan, workspace controls, or connection mode.
                </div>
              )}
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <div className="deft-label">Read</div>
                  <div className="mt-2 space-y-2">
                    {groups.read.map((scope) => (
                      <ScopeBox key={scope} title={scope} body={SCOPE_LABELS[scope] ?? scope} checked={selectedScopes.includes(scope)} onChange={() => toggleScope(scope)} />
                    ))}
                  </div>
                </div>
                <div>
                  <div className="deft-label">Write</div>
                  {groups.actions.length > 0 ? (
                    <div className="mt-2 space-y-2">
                      {groups.actions.map((scope) => (
                        <ScopeBox key={scope} title={scope} body={SCOPE_LABELS[scope] ?? scope} checked={selectedScopes.includes(scope)} onChange={() => toggleScope(scope)} />
                      ))}
                    </div>
                  ) : (
                    <p className="mt-2 rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container)] p-3 text-[12px] text-[var(--on-surface-variant)]">This app requested read-only access. No write permission will be granted.</p>
                  )}
                </div>
              </div>
              {groups.session.map((scope) => (
                <div key={scope} className="mt-4">
                  <ScopeBox title="Stay connected" body={SCOPE_LABELS[scope]!} checked={selectedScopes.includes(scope)} onChange={() => toggleScope(scope)} />
                </div>
              ))}
            </section>

            <section className="rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-4">
              <h2 className="deft-section-title text-[var(--on-surface)]">
                {hasWriteAccess ? 'This app can also' : 'This app cannot'}
              </h2>
              <ul className="mt-3 space-y-2 text-[14px] text-[var(--on-surface)]">
                {hasWriteAccess ? (
                  <>
                    {canWriteTasks ? (
                      <>
                        <Can>Create tasks in projects you can access</Can>
                        <Can>Comment on visible tasks</Can>
                        <Can>Update visible task fields, including status</Can>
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
                      <Can>Create and update wiki knowledge pages</Can>
                    ) : (
                      <Cannot>Edit wiki pages</Cannot>
                    )}
                    {canWriteCalendar && (
                      <Can>Manage your native Deft calendar events</Can>
                    )}
                    {canWriteModules ? (
                      <Can>Create, update, and archive records in apps that are on</Can>
                    ) : (
                      <Cannot>Edit app records</Cannot>
                    )}
                    {canWriteWorkspace && (
                      <Can>Manage notes, inbox, approvals, projects, and agent operations</Can>
                    )}
                    {canInvokeApps ? (
                      <Can>Run reviewed App actions as you</Can>
                    ) : (
                      <Cannot>Run App actions</Cannot>
                    )}
                    {otherActions.map((scope) => <Can key={scope}>{scope}</Can>)}
                  </>
                ) : (
                  <>
                    <Cannot>Create or update tasks</Cannot>
                    <Cannot>Post messages</Cannot>
                    <Cannot>Edit wiki pages</Cannot>
                    <Cannot>Edit app records</Cannot>
                    <Cannot>Run App actions</Cannot>
                    <Cannot>Access private spaces you are not part of</Cannot>
                  </>
                )}
              </ul>
            </section>

            <div className="flex flex-wrap gap-1.5">
              {selectedScopes.map((scope) => (
                <span key={scope} className="deft-chip">
                  {scope}
                </span>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button type="button" onClick={deny} className="deft-btn deft-btn-secondary">
                Cancel
              </button>
              <button type="button" disabled={busy || !hasResourceScope} aria-busy={busy} onClick={approve} className="deft-btn deft-btn-primary">
                Allow access
              </button>
            </div>
          </>
        )}
      </AuthCard>
    </AuthScreen>
  );
}

/** One permission with its tick box: the whole row ticks it. */
function ScopeBox({ title, body, checked, onChange }: { title: string; body: string; checked: boolean; onChange: () => void }) {
  return (
    <Checkbox
      checked={checked}
      onChange={onChange}
      className="min-h-11 w-full items-start! justify-start! rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container)] p-2.5 text-left"
      label={<span className="min-w-0 text-[12px] leading-relaxed text-[var(--on-surface-variant)] [overflow-wrap:anywhere]"><strong className="text-[var(--on-surface)]">{title}</strong><br />{body}</span>}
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
