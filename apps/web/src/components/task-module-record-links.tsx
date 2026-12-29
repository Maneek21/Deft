'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Boxes, Link2, Loader2, Plus, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { onConnectionReturn } from '@/lib/connection-return';
import { getSocket } from '@/lib/socket';
import { groupReloads } from '@/lib/visible-refresh';
import { moduleSearchNotice } from '@/lib/module-search-notice';
import {
  normalizeTaskModuleRecordLinkPage,
  type TaskModuleRecordLink,
} from '@/lib/module-task-links';

type ModuleSearchResult = {
  id: string;
  type: 'module_record';
  title: string;
  snippet: string | null;
  module_name: string;
  collection_name: string;
};

export function TaskModuleRecordLinks({
  taskId,
  canEdit,
  onCountChange,
}: {
  taskId: string;
  canEdit: boolean;
  /** How many there are, or null while nobody knows: they are still read, the read failed, or there are more pages. */
  onCountChange?: (count: number | null) => void;
}) {
  const [links, setLinks] = useState<TaskModuleRecordLink[]>([]);
  const linksRef = useRef<TaskModuleRecordLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ModuleSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  /** Goes up when an app was deleted, turned off or brought back: an open search is run again. */
  const [searchAgain, setSearchAgain] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { sessionCacheScope } = useAuth();
  const searchSequence = useRef(0);
  const loadSequence = useRef(0);

  const load = useCallback(async (options: { offset?: number; append?: boolean; /** What is shown stays until the answer is there. */ quiet?: boolean } = {}) => {
    const offset = options.offset ?? 0;
    const append = options.append ?? false;
    const sequence = ++loadSequence.current;
    if (append) setLoadingMore(true);
    else if (!options.quiet) {
      setLoading(true);
      setLoadingMore(false);
      setLinks([]);
      linksRef.current = [];
      setNextOffset(null);
    }
    setError(null);
    if (!append && !options.quiet) onCountChange?.(null);
    if (options.quiet) setSearchAgain((count) => count + 1);
    if (!sessionCacheScope) {
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    try {
      const response = await api.get(`/api/tasks/${encodeURIComponent(taskId)}/module-records?limit=25&offset=${offset}`);
      if (!response.ok) throw new Error('Unable to load app records.');
      const page = normalizeTaskModuleRecordLinkPage(await response.json());
      if (sequence !== loadSequence.current) return;
      const seen = new Set<string>();
      const next = [...(append ? linksRef.current : []), ...page.links].filter((link) => {
        if (seen.has(link.edgeId)) return false;
        seen.add(link.edgeId);
        return true;
      });
      linksRef.current = next;
      setLinks(next);
      setNextOffset(page.nextOffset);
      onCountChange?.(page.nextOffset === null ? next.length : null);
    } catch (reason) {
      if (sequence !== loadSequence.current || (options.quiet && linksRef.current.length > 0)) return;
      setError(reason instanceof Error ? reason.message : 'Unable to load app records.');
      if (!append) onCountChange?.(null);
    } finally {
      if (sequence === loadSequence.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [onCountChange, sessionCacheScope, taskId]);

  useEffect(() => {
    setAdding(false);
    setQuery('');
    setResults([]);
    setBusyId(null);
    void load();
    return () => { loadSequence.current += 1; };
  }, [load]);

  // An app that is deleted, turned off or brought back takes its records with it.
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !sessionCacheScope) return;
    const socket = getSocket(token);
    const reloads = groupReloads(() => { void load({ quiet: true }); }, 3_000);
    socket.on('module:changed', reloads.ask);
    const stopReturn = onConnectionReturn(socket, reloads.ask);
    return () => {
      stopReturn();
      reloads.stop();
      socket.off('module:changed', reloads.ask);
    };
  }, [load, sessionCacheScope]);

  useEffect(() => {
    const sequence = ++searchSequence.current;
    const trimmed = query.trim();
    if (!adding || trimmed.length === 0) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    setError(null);
    const timer = window.setTimeout(async () => {
      try {
        const response = await api.get(`/api/search?q=${encodeURIComponent(trimmed)}`);
        if (!response.ok) throw new Error('Search failed.');
        const body = await response.json() as { modules?: unknown };
        if (sequence !== searchSequence.current) return;
        const notice = moduleSearchNotice(body);
        if (notice) throw new Error(notice);
        const rows = Array.isArray(body.modules) ? body.modules : [];
        setResults(rows.flatMap((value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
          const row = value as Record<string, unknown>;
          if (
            typeof row.id !== 'string' || !row.id.startsWith('module_record:')
            || typeof row.title !== 'string' || typeof row.module_name !== 'string'
            || typeof row.collection_name !== 'string'
          ) return [];
          return [{
            id: row.id,
            type: 'module_record' as const,
            title: row.title,
            snippet: typeof row.snippet === 'string' ? row.snippet : null,
            module_name: row.module_name,
            collection_name: row.collection_name,
          }];
        }));
      } catch (reason) {
        if (sequence === searchSequence.current) {
          setError(reason instanceof Error ? reason.message : 'Search failed.');
          setResults([]);
        }
      } finally {
        if (sequence === searchSequence.current) setSearching(false);
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [adding, query, searchAgain]);

  const linkedIds = useMemo(() => new Set(links.map((link) => link.resourceId)), [links]);
  const availableResults = results.filter((result) => !linkedIds.has(result.id));

  const attach = async (resourceId: string) => {
    setBusyId(resourceId);
    setError(null);
    try {
      const response = await api.post(`/api/tasks/${encodeURIComponent(taskId)}/module-records`, {
        resource_id: resourceId,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: unknown };
        throw new Error(typeof body.error === 'string' ? body.error : 'Unable to attach the record.');
      }
      await load();
      setAdding(false);
      setQuery('');
      setResults([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to attach the record.');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (link: TaskModuleRecordLink) => {
    setBusyId(link.resourceId);
    setError(null);
    try {
      const response = await api.delete(
        `/api/tasks/${encodeURIComponent(taskId)}/module-records/${encodeURIComponent(link.recordId)}`,
      );
      if (!response.ok) throw new Error('Unable to remove the link.');
      const next = links.filter((candidate) => candidate.edgeId !== link.edgeId);
      linksRef.current = next;
      setLinks(next);
      onCountChange?.(nextOffset === null ? next.length : null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to remove the link.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section aria-label="App records">
      <div className="flex min-h-9 items-center justify-between gap-3 max-[720px]:min-h-11 pointer-coarse:min-h-11">
        <h4 className="deft-label flex items-center gap-1.5"><Boxes size={13} aria-hidden="true" /> App records</h4>
        {canEdit && !adding && (
          <button type="button" onClick={() => { setAdding(true); setError(null); }} className="deft-btn deft-btn-ghost deft-btn-sm">
            <Plus size={14} aria-hidden="true" /> Attach
          </button>
        )}
      </div>

      {adding && (
        <div className="mb-2 rounded-[var(--radius-lg)] bg-[var(--surface-container-low)] p-2">
          <div className="flex items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search size={14} aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--outline)]" />
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search app records…"
                aria-label="Search app records"
                className="deft-input px-8 text-[13px]"
              />
              {searching && <Loader2 size={14} aria-label="Searching" className="absolute right-2.5 top-1/2 -mt-[7px] animate-spin text-[var(--outline)]" />}
            </div>
            <button type="button" aria-label="Close record search" onClick={() => { setAdding(false); setQuery(''); setResults([]); }} className="deft-icon-button">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          {query.trim() && !searching && !error && availableResults.length === 0 && (
            <p className="px-2 py-2 text-[13px] leading-5 text-[var(--outline)]">No matching records.</p>
          )}
          {availableResults.length > 0 && (
            <div className="mt-1 max-h-52 overflow-y-auto">
              {availableResults.map((result) => (
                <button
                  type="button"
                  key={result.id}
                  disabled={busyId !== null}
                  onClick={() => void attach(result.id)}
                  className="deft-menu-item flex min-h-11 w-full items-center gap-2 px-2 py-1.5 text-left"
                >
                  {busyId === result.id ? <Loader2 size={14} aria-hidden="true" className="flex-shrink-0 animate-spin" /> : <Link2 size={14} aria-hidden="true" className="flex-shrink-0 text-[var(--outline)]" />}
                  <RecordText title={result.title} from={`${result.module_name} · ${result.collection_name}`} />
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="mb-2 flex items-center justify-between gap-3 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] px-3 py-2 text-[13px] leading-5 text-[var(--danger)]">
          {error}
          {links.length === 0 && <button type="button" onClick={() => void load()} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>}
        </div>
      )}
      {loading ? (
        <div role="status" className="flex items-center gap-2 py-1 text-[13px] leading-5 text-[var(--outline)]"><Loader2 size={14} aria-hidden="true" className="animate-spin" /> Loading records…</div>
      ) : links.length === 0 ? (
        // After a failed read nobody knows whether there are any.
        !error && <p className="py-1 text-[13px] leading-5 text-[var(--outline)]">No app records attached.</p>
      ) : (
        <div className="-mx-2">
          {links.map((link) => (
            <div key={link.edgeId} className="flex min-h-11 items-center gap-2 rounded-[var(--radius-md)] px-2 hover:bg-[var(--bg-hover)]">
              <Boxes size={14} aria-hidden="true" className="flex-shrink-0 text-[var(--outline)]" />
              <Link href={link.url} className="flex min-w-0 flex-1 rounded-[var(--radius-sm)] py-1">
                <RecordText title={link.title} from={`${link.moduleName} · ${link.collectionName}`} />
              </Link>
              {canEdit && (
                <button type="button" aria-label={`Remove ${link.title}`} disabled={busyId !== null} onClick={() => void remove(link)} className="deft-icon-button">
                  {busyId === link.resourceId ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : <X size={14} aria-hidden="true" />}
                </button>
              )}
            </div>
          ))}
          {nextOffset !== null && (
            <button type="button" disabled={loadingMore} aria-busy={loadingMore} onClick={() => void load({ offset: nextOffset, append: true })} className="deft-btn deft-btn-ghost w-full max-[720px]:mt-1.5 pointer-coarse:mt-1.5">
              {loadingMore ? 'Loading more…' : `Load more records · ${links.length} loaded`}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function RecordText({ title, from }: { title: string; from: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-[13px] font-medium leading-5 text-[var(--on-surface)]" title={title}>{title}</span>
      <span className="block truncate text-[12px] leading-4 text-[var(--outline)]">{from}</span>
    </span>
  );
}
