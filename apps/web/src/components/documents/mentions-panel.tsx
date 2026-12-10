'use client';

// The Mentions tab (S6): where this document is mentioned, from S3's
// GET /api/documents/:id/mentioned-in (view and up). The server lists only
// the places the viewer can see, each with a title and a link and never the
// source's text; this panel shows exactly those items.

import Link from 'next/link';
import useSWR from 'swr';
import { CheckSquare, FileText, MessageSquare, BookOpen, type LucideIcon } from 'lucide-react';
import { formatDateTime, formatRelative } from '@/lib/time';
import { documentMentionedInKey, fetchScopedJson, type SessionScope } from './document-keys';

export type MentionedIn = { source_kind: string; source_id: string; title: string; link: string; at: string };

const KIND: Record<string, { label: string; icon: LucideIcon }> = {
  message: { label: 'Chat message', icon: MessageSquare },
  task: { label: 'Task', icon: CheckSquare },
  task_comment: { label: 'Task comment', icon: CheckSquare },
  wiki_page: { label: 'Wiki page', icon: BookOpen },
  document: { label: 'Document', icon: FileText },
};

/** Only links inside the app are followed (the server builds them; anything else is shown without a link). */
const inApp = (link: string) => link.startsWith('/') && !link.startsWith('//');

export function MentionsPanel({ documentId, scope }: { documentId: string; scope: SessionScope }) {
  const { data, error, isValidating, mutate } = useSWR<{ mentioned_in: MentionedIn[] }>(documentMentionedInKey(scope, documentId), fetchScopedJson,
    { revalidateOnFocus: true });
  if (error && !data) {
    return (
      <div className="flex flex-col items-start gap-2 p-3">
        <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Could not load where this document is mentioned.</p>
        <button type="button" disabled={isValidating} onClick={() => { void mutate(); }} className="deft-btn deft-btn-sm deft-btn-secondary">Try again</button>
      </div>
    );
  }
  if (!data) {
    return (
      <div aria-busy="true" className="flex flex-col gap-2 p-3">
        {[0, 1, 2].map((index) => <div key={index} aria-hidden className="skeleton h-10 w-full" />)}
      </div>
    );
  }
  const items = Array.isArray(data.mentioned_in) ? data.mentioned_in : [];
  if (items.length === 0) {
    return <p className="p-4 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Nothing you can see mentions this document yet.</p>;
  }
  return (
    <ul aria-label="Mentioned in" className="flex min-w-0 flex-col gap-1 p-3">
      {items.map((item) => {
        const kind = KIND[item.source_kind] ?? { label: 'Mention', icon: FileText };
        const Icon = kind.icon;
        const body = (
          <>
            <Icon size={14} strokeWidth={1.5} aria-hidden className="mt-0.5 flex-shrink-0" style={{ color: 'var(--outline)' }} />
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 block break-words text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>{item.title}</span>
              <span className="block truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(item.at)}>
                {`${kind.label} · ${formatRelative(item.at)}`}
              </span>
            </span>
          </>
        );
        return (
          <li key={`${item.source_kind}:${item.source_id}`} className="min-w-0">
            {inApp(item.link) ? (
              <Link href={item.link} className="flex min-w-0 items-start gap-2 rounded-lg px-2 py-2 hover:bg-[var(--surface-container)]">{body}</Link>
            ) : (
              <div className="flex min-w-0 items-start gap-2 rounded-lg px-2 py-2">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
