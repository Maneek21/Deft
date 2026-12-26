'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import { read, send } from '@/lib/settings-request';
import { LoadFailed } from '@/components/load-failed';
import ConfirmDialog from '@/components/confirm-dialog';
import { formatRelative } from '@/lib/time';
import { SettingsSectionNav } from '@/components/settings-section-nav';
import {
  Calendar,
  Copy,
  Check,
  RefreshCw,
  Trash2,
  Plus,
  KeyRound,
  ChevronDown,
  ChevronRight,
  Loader2,
  AlertCircle,
  Eye,
  PauseCircle,
  PlayCircle,
} from 'lucide-react';

type Subscription = {
  id: string;
  ics_url: string;
  label: string | null;
  sync_interval_min: number;
  is_active: boolean;
  last_synced_at: string | null;
  last_error: string | null;
  last_event_count: number | null;
  created_at: string;
  updated_at: string;
};

const INTERVAL_OPTIONS = [
  { value: 5, label: '5 min' },
  { value: 15, label: '15 min' },
  { value: 30, label: '30 min' },
  { value: 60, label: '60 min' },
];

const PROVIDERS = [
  { id: 'google', label: 'Google', hint: 'Settings -> calendar -> Integrate calendar -> Secret address in iCal format.' },
  { id: 'apple', label: 'Apple/iCloud', hint: 'Share Calendar -> Public Calendar -> copy the webcal URL.' },
  { id: 'outlook', label: 'Outlook', hint: 'Settings -> Calendar -> Shared calendars -> Publish -> ICS URL.' },
  { id: 'fastmail', label: 'Fastmail', hint: 'Calendar settings -> Sharing -> private iCalendar feed URL.' },
  { id: 'generic', label: 'Generic ICS', hint: 'Paste any private, public, or webcal ICS feed URL.' },
] as const;

type ProviderId = typeof PROVIDERS[number]['id'];

type FeedPreview = {
  calendar_name: string | null;
  event_count: number;
  upcoming: Array<{
    uid: string;
    title: string;
    starts_at: string;
    ends_at: string | null;
    all_day: boolean;
    location: string | null;
  }>;
};

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function formatDateTime(value: string | null): string {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function nextSyncAt(sub: Subscription): string {
  if (!sub.is_active) return 'Paused';
  if (!sub.last_synced_at) return 'Due now';
  const date = new Date(sub.last_synced_at);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  date.setMinutes(date.getMinutes() + sub.sync_interval_min);
  return formatDateTime(date.toISOString());
}

export default function CalendarSettingsPage() {
  const [section, setSection] = useState<'connected' | 'share'>('connected');
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full min-w-0 max-w-4xl px-4 py-7 md:px-6">
        <div className="mb-6 border-b pb-6" style={{ borderColor: 'var(--border)' }}>
          <h1
            className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]"
          >
            Calendar connections
          </h1>
          <p className="text-sm mt-2 leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            Connect calendars with ICS links: show Deft work in your calendar, and read external calendar events into Deft without OAuth.
          </p>
        </div>

        <SettingsSectionNav
          label="Calendar settings sections"
          sections={[{ id: 'connected', label: 'Connected calendars' }, { id: 'share', label: 'Share Deft calendar' }]}
          value={section}
          onChange={setSection}
        />
        <div hidden={section !== 'connected'}><InboundSection /></div>
        <div hidden={section !== 'share'}><OutboundSection /></div>
      </div>
    </div>
  );
}

// ── Section A: Subscribe Deft to your calendar (outbound) ─────────────────────

function OutboundSection() {
  const [feedUrl, setFeedUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [howToOpen, setHowToOpen] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [error, setError] = useState('');
  const [feedFailed, setFeedFailed] = useState<{ refused: boolean } | null>(null);

  const loadFeed = async () => {
    setLoading(true);
    const answer = await read<{ feed_url: string }>(api.get('/api/ics/my-feed-url'));
    if (answer.ok) setFeedUrl(answer.data.feed_url);
    setFeedFailed(answer.ok ? null : { refused: answer.refused });
    setLoading(false);
  };

  useEffect(() => {
    void loadFeed();
  }, []);

  const copy = async () => {
    if (!feedUrl) return;
    if (!(await copyOrShow(feedUrl))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const regenerate = async () => {
    setRegenerating(true);
    setError('');
    try {
      const r = await api.post('/api/ics/my-feed-url/regenerate', {});
      if (!r.ok) throw new Error('Regenerate failed');
      const j = await r.json();
      setFeedUrl(j.feed_url);
      setConfirmRegen(false);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setRegenerating(false);
    }
  };

  return (
    <section className="mb-10">
      <h3 className="deft-section-title mb-1">
        Show Deft in your calendar
      </h3>
      <p className="text-sm mb-3 leading-relaxed" style={{ color: 'var(--muted)' }}>
        Paste this URL into your calendar app to see your Deft tasks alongside your other events. Your calendar app re-fetches automatically — no OAuth, no plugin.
      </p>

      <div
        className="deft-soft-card p-4"
      >
        <div className="flex items-start gap-3">
          <div
            className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0"
            style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
          >
            <Calendar size={14} />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>
              Your personal Deft feed URL
            </p>
            <p className="text-sm mt-0.5 leading-snug" style={{ color: 'var(--muted)' }}>
              Tasks with due dates and synced events for the next 12 months.
            </p>
          </div>
        </div>

        <div className="mt-3">
          {error && (
            <div
              className="mb-2 px-3 py-2 text-sm rounded"
              style={{ background: 'var(--danger-subtle)', color: 'var(--on-surface)' }}
            >
              {error}
            </div>
          )}

          {loading ? (
            <div className="h-9 flex items-center text-sm" style={{ color: 'var(--muted)' }}>
              <Loader2 size={13} className="animate-spin mr-2" /> Loading…
            </div>
          ) : feedUrl ? (
            <div className="flex gap-2">
              <input
                type="text"
                readOnly
                value={feedUrl}
                aria-label="Your personal Deft feed URL"
                onFocus={(e) => e.currentTarget.select()}
                className="deft-input flex-1 font-mono"
              />
              <button
                type="button"
                onClick={copy}
                className={`deft-btn ${copied ? 'deft-btn-primary' : 'deft-btn-secondary'}`}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          ) : feedFailed ? (
            <LoadFailed what="your calendar feed address" refused={feedFailed.refused} onRetry={() => void loadFeed()} />
          ) : null}
        </div>

        {/* How to subscribe disclosure */}
        <button
          type="button"
          onClick={() => setHowToOpen((v) => !v)}
          className="deft-btn deft-btn-ghost deft-btn-sm mt-3"
        >
          {howToOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          How to subscribe
        </button>

        {howToOpen && (
          <div className="mt-2 space-y-2 text-sm leading-relaxed" style={{ color: 'var(--foreground-secondary)' }}>
            <p>
              <span className="font-medium" style={{ color: 'var(--foreground)' }}>Apple Calendar.</span>{' '}
              File → New Calendar Subscription → paste the URL.
            </p>
            <p>
              <span className="font-medium" style={{ color: 'var(--foreground)' }}>Google Calendar.</span>{' '}
              On the web: Other calendars → + → From URL → paste.
            </p>
            <p>
              <span className="font-medium" style={{ color: 'var(--foreground)' }}>Outlook.</span>{' '}
              Add calendar → Subscribe from web → paste.
            </p>
          </div>
        )}

        {/* Regenerate */}
        <div className="mt-4 pt-3" style={{ borderTop: '1px solid var(--border)' }}>
          {confirmRegen ? (
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="inline-flex items-center gap-1.5 text-sm"
                style={{ color: 'var(--foreground-secondary)' }}
              >
                <AlertCircle size={12} />
                This invalidates the current URL — calendars subscribed to it will stop receiving updates.
              </span>
              <div className="flex gap-2 ml-auto">
                <button
                  type="button"
                  onClick={() => setConfirmRegen(false)}
                  disabled={regenerating}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={regenerate}
                  disabled={regenerating}
                  className="deft-btn deft-btn-danger deft-btn-sm"
                >
                  <RefreshCw size={12} className={regenerating ? 'animate-spin' : ''} />
                  {regenerating ? 'Rotating…' : 'Confirm regenerate'}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmRegen(true)}
              disabled={!feedUrl}
              className="deft-btn deft-btn-ghost deft-btn-sm"
            >
              <KeyRound size={12} />
              Regenerate URL
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

// ── Section B: Subscribe Deft to other calendars (inbound) ────────────────────

function InboundSection() {
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [whereOpen, setWhereOpen] = useState(false);

  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);

  const refresh = async () => {
    setLoading(true);
    const answer = await read<Subscription[]>(api.get('/api/ics/subscriptions'));
    setLoadFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) setSubs(answer.data);
    setLoading(false);
  };

  useEffect(() => {
    refresh();
  }, []);

  return (
    <section>
      <div className="flex items-center justify-between mb-1">
        <h3 className="deft-section-title">
          Connect external calendars to Deft
        </h3>
        {!showAdd && (
          <button
            onClick={() => setShowAdd(true)}
            className="deft-btn deft-btn-primary deft-btn-sm"
          >
            <Plus size={12} />
            Add
          </button>
        )}
      </div>
      <p className="text-sm mb-3 leading-relaxed" style={{ color: 'var(--muted)' }}>
        Paste a secret ICS feed URL from Google, iCloud, or Outlook to read those events into Deft. The agent uses them for context — nothing's sent back.
      </p>

      {showAdd && (
        <AddSubscriptionForm
          onCreated={(sub) => {
            setSubs((prev) => [...prev, sub]);
            setShowAdd(false);
          }}
          onCancel={() => setShowAdd(false)}
        />
      )}

      <div className="space-y-2 mb-3">
        {loading ? (
          <div
            className="deft-soft-card p-4 flex items-center gap-2 text-sm"
            style={{ color: 'var(--muted)' }}
          >
            <Loader2 size={13} className="animate-spin" /> Loading subscriptions…
          </div>
        ) : loadFailed && subs.length === 0 ? (
          <LoadFailed what="calendar connections" refused={loadFailed.refused} onRetry={() => void refresh()} />
        ) : subs.length === 0 ? (
          <div
            className="deft-soft-card p-4 text-sm leading-relaxed"
            style={{ color: 'var(--muted)' }}
          >
            No inbound calendar subscriptions yet. Add one above to start ingesting events.
          </div>
        ) : (
          subs.map((s) => (
            <SubscriptionRow
              key={s.id}
              sub={s}
              onChange={(next) => setSubs((prev) => prev.map((p) => (p.id === next.id ? next : p)))}
              onRemove={(id) => setSubs((prev) => prev.filter((p) => p.id !== id))}
            />
          ))
        )}
      </div>

      <button
        type="button"
        onClick={() => setWhereOpen((v) => !v)}
        className="deft-btn deft-btn-ghost deft-btn-sm"
      >
        {whereOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        How to find your secret ICS URL
      </button>

      {whereOpen && (
        <div className="mt-2 space-y-2 text-sm leading-relaxed" style={{ color: 'var(--foreground-secondary)' }}>
          <p>
            <span className="font-medium" style={{ color: 'var(--foreground)' }}>Google Calendar.</span>{' '}
            Settings → Settings for my calendars → pick the calendar → Integrate calendar → "Secret address in iCal format".
          </p>
          <p>
            <span className="font-medium" style={{ color: 'var(--foreground)' }}>iCloud.</span>{' '}
            On iCloud.com or in Calendar app: right-click the calendar → Share Calendar → enable Public Calendar → copy URL.
          </p>
          <p>
            <span className="font-medium" style={{ color: 'var(--foreground)' }}>Outlook.</span>{' '}
            Settings → Calendar → Shared calendars → Publish a calendar → copy the ICS URL.
          </p>
        </div>
      )}
    </section>
  );
}

function AddSubscriptionForm({
  onCreated,
  onCancel,
}: {
  onCreated: (sub: Subscription) => void;
  onCancel: () => void;
}) {
  const fieldId = useId();
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const [interval, setInterval] = useState<number>(15);
  const [submitting, setSubmitting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [provider, setProvider] = useState<ProviderId>('google');
  const [preview, setPreview] = useState<FeedPreview | null>(null);
  const [err, setErr] = useState('');

  const selectedProvider = PROVIDERS.find((item) => item.id === provider) ?? PROVIDERS[0];

  const previewFeed = async () => {
    setPreviewing(true);
    setErr('');
    setPreview(null);
    try {
      const trimmed = url.trim();
      if (!trimmed) throw new Error('URL required');
      const r = await api.post('/api/ics/preview', { ics_url: trimmed });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || j.error || 'Preview failed');
      setPreview(j as FeedPreview);
      if (!label.trim() && j.calendar_name) setLabel(j.calendar_name);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setPreviewing(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErr('');
    try {
      const trimmed = url.trim();
      // The API auto-rewrites webcal:// → https://, but some browsers reject
      // webcal in <input type="url"> validation, so we accept it as text.
      if (!trimmed) throw new Error('URL required');
      const r = await api.post('/api/ics/subscriptions', {
        ics_url: trimmed,
        label: label.trim() || preview?.calendar_name || selectedProvider.label,
        sync_interval_min: interval,
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || j.detail || 'Failed to add subscription');
      onCreated(j as Subscription);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      className="deft-soft-card mb-3 p-4 space-y-3"
    >
      {err && (
        <div role="alert" className="px-3 py-2 text-sm rounded" style={{ background: 'var(--danger-subtle)', color: 'var(--on-surface)' }}>
          {err}
        </div>
      )}
      <div>
        <label className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
          Calendar provider
        </label>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1">
          {PROVIDERS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setProvider(item.id)}
              className="deft-pill"
              data-active={provider === item.id}
              aria-pressed={provider === item.id}
            >
              {item.label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-sm leading-relaxed" style={{ color: 'var(--muted)' }}>
          {selectedProvider.hint}
        </p>
      </div>
      <div>
        <label htmlFor={`${fieldId}-url`} className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
          ICS URL
        </label>
        <input
          id={`${fieldId}-url`}
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://calendar.google.com/… or webcal://…"
          autoFocus
          required
          className="deft-input w-full font-mono"
        />
      </div>
      {preview && (
        <div className="rounded-md p-3" style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}>
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium" style={{ color: 'var(--foreground)' }}>
                {preview.calendar_name || 'Calendar feed'}
              </p>
              <p className="text-sm" style={{ color: 'var(--muted)' }}>
                Found {preview.event_count} event{preview.event_count === 1 ? '' : 's'}.
              </p>
            </div>
            <span className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-full" style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}>
              <Check size={11} /> Preview ok
            </span>
          </div>
          {preview.upcoming.length > 0 && (
            <div className="mt-3 space-y-1">
              {preview.upcoming.map((event) => (
                <div key={event.uid} className="flex justify-between gap-3 text-sm">
                  <span className="truncate" style={{ color: 'var(--foreground-secondary)' }}>{event.title}</span>
                  <span className="shrink-0" style={{ color: 'var(--muted)' }}>{formatDateTime(event.starts_at)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="flex gap-3">
        <div className="flex-1">
          <label htmlFor={`${fieldId}-label`} className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Label <span className="font-normal normal-case" style={{ color: 'var(--muted)' }}>(optional)</span>
          </label>
          <input
            id={`${fieldId}-label`}
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Personal calendar"
            maxLength={120}
            className="deft-input w-full"
          />
        </div>
        <div>
          <label htmlFor={`${fieldId}-sync`} className="text-sm font-semibold block mb-1.5" style={{ color: 'var(--muted)' }}>
            Sync every
          </label>
          <select
            id={`${fieldId}-sync`}
            value={interval}
            onChange={(e) => setInterval(Number(e.target.value))}
            className="deft-input"
          >
            {INTERVAL_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          className="deft-btn deft-btn-secondary"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={previewFeed}
          disabled={previewing || submitting || !url.trim()}
          className="deft-btn deft-btn-secondary"
        >
          <Eye size={12} />
          {previewing ? 'Previewing...' : 'Preview'}
        </button>
        <button
          type="submit"
          disabled={submitting || previewing || !url.trim()}
          className="deft-btn deft-btn-primary"
        >
          {submitting ? 'Adding…' : 'Add subscription'}
        </button>
      </div>
    </form>
  );
}

function SubscriptionRow({
  sub,
  onChange,
  onRemove,
}: {
  sub: Subscription;
  onChange: (next: Subscription) => void;
  onRemove: (id: string) => void;
}) {
  const [syncing, setSyncing] = useState(false);
  const [justSynced, setJustSynced] = useState(false);
  const [err, setErr] = useState('');
  const [asking, setAsking] = useState(false);

  const sync = async () => {
    setSyncing(true);
    setErr('');
    try {
      const r = await api.post(`/api/ics/subscriptions/${sub.id}/sync`, {});
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || j.error || 'Sync failed');
      if (j.subscription) onChange(j.subscription as Subscription);
      setJustSynced(true);
      setTimeout(() => setJustSynced(false), 2000);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSyncing(false);
    }
  };

  /** Its removal is on its way or done: a second one does nothing. */
  const removing = useRef(false);
  const remove = async () => {
    setAsking(false);
    if (removing.current) return;
    removing.current = true;
    setErr('');
    // A 404 means the row was already gone, which is the same outcome.
    const status = await api.delete(`/api/ics/subscriptions/${sub.id}`).then((r) => r.status, () => 0);
    if ((status >= 200 && status < 300) || status === 404) return onRemove(sub.id);
    removing.current = false;
    setErr(status === 403 ? 'You don’t have access to remove this calendar.' : 'Could not remove this calendar. Try again.');
  };

  const toggleActive = async () => {
    setErr('');
    const answer = await read<Subscription>(api.patch(`/api/ics/subscriptions/${sub.id}`, { is_active: !sub.is_active }));
    if (answer.ok) onChange(answer.data);
    else setErr(answer.reason);
  };

  const displayLabel = sub.label || truncate(sub.ics_url, 40);

  let status: { text: string; tone: 'ok' | 'muted' | 'error' };
  if (sub.last_error) {
    status = { text: `error: ${truncate(sub.last_error, 80)}`, tone: 'error' };
  } else if (sub.last_synced_at) {
    const count = sub.last_event_count ?? 0;
    status = {
      text: `synced ${count} event${count === 1 ? '' : 's'} ${formatRelative(sub.last_synced_at)}`,
      tone: 'ok',
    };
  } else {
    status = { text: 'never synced', tone: 'muted' };
  }

  return (
    <div
      className="deft-soft-card p-4"
    >
      <div className="flex items-start gap-3">
        <div
          className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: 'var(--surface)', color: 'var(--foreground-secondary)' }}
        >
          <Calendar size={14} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium truncate" style={{ color: 'var(--foreground)' }}>
            {displayLabel}
          </p>
          {sub.label && (
            <p className="text-[11px] mt-0.5 truncate font-mono" style={{ color: 'var(--muted)' }}>
              {truncate(sub.ics_url, 60)}
            </p>
          )}
          <div className="mt-1 flex items-center gap-2 flex-wrap">
            <span
              className="text-[11px] px-1.5 py-0.5 rounded-full"
              style={{
                background: sub.is_active ? 'var(--status-done-bg)' : 'var(--surface)',
                color: sub.is_active ? 'var(--status-done-fg)' : 'var(--muted)',
              }}
            >
              {sub.is_active ? 'active' : 'paused'}
            </span>
            <span
              className="text-[11px] px-1.5 py-0.5 rounded-full inline-flex items-center gap-1"
              style={{
                background:
                  status.tone === 'error'
                    ? 'var(--danger-subtle)'
                    : status.tone === 'ok'
                      ? 'var(--status-done-bg)'
                      : 'var(--surface)',
                color:
                  status.tone === 'error'
                    ? 'var(--error)'
                    : status.tone === 'ok'
                      ? 'var(--status-done-fg)'
                      : 'var(--muted)',
              }}
            >
              {justSynced && <Check size={10} />}
              {status.text}
            </span>
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
              every {sub.sync_interval_min} min
            </span>
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
              next sync: {nextSyncAt(sub)}
            </span>
          </div>
          {err && (
            <p className="mt-2 text-[11px]" style={{ color: 'var(--error)' }}>
              {err}
            </p>
          )}
        </div>
        <div className="flex flex-shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleActive}
            title={sub.is_active ? 'Pause subscription' : 'Resume subscription'}
            className="deft-icon-button"
          >
            {sub.is_active ? <PauseCircle size={12} /> : <PlayCircle size={12} />}
          </button>
          <button
            type="button"
            onClick={sync}
            disabled={syncing}
            aria-busy={syncing}
            title="Sync now"
            className="deft-btn deft-btn-secondary deft-btn-sm"
          >
            <RefreshCw size={12} aria-hidden="true" className={syncing ? 'animate-spin' : ''} />
            {/* The label says it is busy too: under reduced motion the icon stands still (170 retest). */}
            {syncing ? 'Syncing…' : 'Sync now'}
          </button>
          <button
            type="button"
            onClick={() => { if (!removing.current) setAsking(true); }}
            title="Remove subscription"
            className="deft-icon-button"
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
      {asking && (
        <ConfirmDialog
          title="Remove this calendar?"
          message={`"${displayLabel}" and its events will no longer show in Deft. The calendar itself stays as it is. To see it here again, you need its address.`}
          confirmLabel="Remove calendar"
          danger
          onConfirm={() => void remove()}
          onCancel={() => setAsking(false)}
        />
      )}
    </div>
  );
}
