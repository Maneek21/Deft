'use client';

// Settings → AI configuration → Web search, for owners and admins: whether
// Defty may search the web, and the workspace's Tavily key. The key goes to
// the server once and never comes back.

import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { read, type Answer } from '@/lib/settings-request';
import { Callout } from '@/components/controls/callout';
import { LoadFailed } from '@/components/load-failed';
import { AppDialog } from '@/components/overlay-primitives';

type WebSearchSettings = { enabled: boolean; has_key: boolean; searches_today: number; searches_per_day: number };

export function WebSearchSetting() {
  const id = useId();
  const [settings, setSettings] = useState<WebSearchSettings | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState<'key' | 'switch' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');

  const load = useCallback(async () => {
    setFailed(null);
    const answer = await read<WebSearchSettings>(api.get('/api/web-search'));
    if (answer.ok) setSettings(answer.data);
    else setFailed({ refused: answer.refused });
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (what: 'key' | 'switch' | 'delete', request: () => Promise<Response>, done: string): Promise<Answer<WebSearchSettings>> => {
    setBusy(what);
    setError(null);
    setSaid('');
    const answer = await read<WebSearchSettings>(request());
    if (answer.ok) {
      setSettings(answer.data);
      setSaid(done);
    } else {
      setError(answer.reason);
    }
    setBusy(null);
    return answer;
  };

  const turn = async (on: boolean) => {
    const answer = await run('switch', () => api.patch('/api/web-search', { enabled: on }), on ? 'Web search is on.' : 'Web search is off.');
    // Refused: somebody else changed it meanwhile, a deleted key for one.
    if (!answer.ok) void load();
  };

  const saveKey = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !key.trim()) return;
    const answer = await run('key', () => api.put('/api/web-search/key', { api_key: key.trim() }), 'The key works. Web search is on.');
    if (!answer.ok) return;
    setKey('');
    setReplacing(false);
  };

  const closeDelete = () => {
    if (busy) return;
    setDeleting(false);
    setError(null);
  };

  if (!settings) {
    return failed
      ? <LoadFailed what="the web search setting" refused={failed.refused} onRetry={() => { void load(); }} />
      : <div aria-busy="true" aria-label="Loading" className="skeleton h-32 rounded-xl" />;
  }

  const { enabled, has_key: hasKey } = settings;
  return (
    <div className="flex flex-col gap-4">
      <div className="deft-soft-card p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h4 id={`${id}-switch`} className="text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>Defty can search the web</h4>
            <p id={`${id}-help`} className="mt-1 text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
              Defty sends the words it searches for to Tavily.
            </p>
          </div>
          {hasKey && (
            <button type="button" role="switch" aria-checked={enabled} aria-labelledby={`${id}-switch`} aria-describedby={`${id}-help`} disabled={busy !== null}
              onClick={() => { void turn(!enabled); }}
              className="deft-control deft-control-sm flex shrink-0 items-center justify-center">
              <span className="deft-switch relative block h-[18px] w-8 rounded-full border" style={{
                background: enabled ? 'var(--accent-fill)' : 'var(--outline)', borderColor: enabled ? 'var(--primary-container)' : 'var(--input-border)',
              }}>
                <span className="deft-switch-thumb absolute top-px h-3.5 w-3.5 rounded-full" style={{ background: 'white', left: 1, transform: enabled ? 'translateX(14px)' : 'none' }} />
              </span>
            </button>
          )}
        </div>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
          <li>Only when someone asks Defty in chat, and not for guests.</li>
          <li>The person who asked sees the words and the sources under the answer.</li>
          <li>At most 3 searches for an answer and {settings.searches_per_day} a day for the workspace.</li>
        </ul>

        {hasKey && !replacing ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-4" style={{ borderColor: 'var(--ghost-border)' }}>
            <p className="mr-auto min-w-0 text-[13px]" style={{ color: 'var(--on-surface)' }}>
              Tavily key saved. {settings.searches_today === 1 ? '1 search' : `${settings.searches_today} searches`} today.
            </p>
            <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" disabled={busy !== null} onClick={() => { setReplacing(true); setError(null); setSaid(''); }}>Replace key</button>
            <button type="button" className="deft-btn deft-btn-ghost deft-btn-sm" disabled={busy !== null} onClick={() => { setDeleting(true); setError(null); setSaid(''); }}>Delete key</button>
          </div>
        ) : (
          <form onSubmit={(event) => { void saveKey(event); }} className="mt-4 border-t pt-4" style={{ borderColor: 'var(--ghost-border)' }}>
            <label htmlFor={`${id}-key`} className="mb-1.5 block text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>Tavily API key</label>
            <div className="flex flex-wrap gap-2">
              <input id={`${id}-key`} type="password" autoComplete="off" spellCheck={false} value={key} onChange={(event) => setKey(event.target.value)}
                autoFocus={replacing} placeholder="tvly-…" aria-describedby={`${id}-key-help`} className="deft-input min-w-[200px] flex-1 font-mono" />
              <button type="submit" className="deft-btn deft-btn-primary" disabled={busy !== null || !key.trim()}>
                {busy === 'key' ? 'Checking…' : enabled ? 'Save key' : 'Save and turn on'}
              </button>
              {replacing && <button type="button" className="deft-btn deft-btn-secondary" disabled={busy !== null} onClick={() => { setReplacing(false); setKey(''); setError(null); }}>Cancel</button>}
            </div>
            <p id={`${id}-key-help`} className="mt-1.5 text-[12px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
              Deft tries the key with one search, keeps it encrypted and never shows it again.
            </p>
          </form>
        )}
      </div>
      <p role="status" className={said ? 'text-[13px]' : 'sr-only'} style={{ color: 'var(--on-surface-variant)' }}>{said}</p>
      {error && !deleting && <Callout tone="error" urgent onClose={() => setError(null)}>{error}</Callout>}
      {deleting && (
        <AppDialog
          onClose={closeDelete}
          title="Delete the Tavily key?"
          description="This also turns web search off. To turn it on again, add a key."
          danger
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="deft-btn deft-btn-secondary" disabled={busy !== null} onClick={closeDelete}>Cancel</button>
              <button type="button" className="deft-btn deft-btn-danger" disabled={busy !== null} aria-busy={busy === 'delete'} onClick={() => {
                void run('delete', () => api.delete('/api/web-search/key'), 'The key is deleted. Web search is off.').then((answer) => { if (answer.ok) setDeleting(false); });
              }}>{busy === 'delete' ? 'Deleting…' : 'Delete key'}</button>
            </div>
          )}
        >
          {error ? <Callout tone="error" urgent>{error}</Callout> : <span />}
        </AppDialog>
      )}
    </div>
  );
}
