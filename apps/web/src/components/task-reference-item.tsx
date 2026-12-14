import Link from 'next/link';
import { FileText } from 'lucide-react';
import { PersonAvatar } from './person-avatar';
import { taskReferenceRow, type TaskReference } from '../lib/task-references';

/** One backlink on the task page: a document opens as a link, a message opens its chat via `onOpen`. */
export function TaskReferenceItem({ reference: ref, onOpen }: { reference: TaskReference; onOpen: (href: string) => void }) {
  const row = taskReferenceRow(ref);
  if (row.kind === 'document') {
    return (
      <Link href={row.href}
        className="flex items-start gap-2.5 min-h-11 px-3 py-2 rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)] transition-colors">
        <span className="mt-0.5 w-6 shrink-0 text-center text-[16px] leading-6 text-[var(--on-surface-variant)]">
          {row.icon ?? <FileText size={16} aria-hidden="true" className="inline" />}
        </span>
        <div className="flex-1 min-w-0">
          <span className="block text-[13px] leading-5 font-medium truncate text-[var(--on-surface)]">
            {row.title}
          </span>
          {row.preview && (
            <p className="text-[12px] truncate leading-4 text-[var(--outline)]">
              {row.preview}
            </p>
          )}
        </div>
      </Link>
    );
  }
  if (row.kind === 'other') {
    return (
      <div className="px-3 py-2 rounded-[var(--radius-md)] text-[13px] leading-5 text-[var(--outline)]">
        {ref.author_name || 'Unknown'}
      </div>
    );
  }
  const { href } = row;
  const ground = 'flex w-full min-h-11 items-start gap-2.5 rounded-[var(--radius-md)] px-3 py-2 text-left';
  const body = (
    <>
      {/* Nobody to name, nobody to draw. */}
      {ref.author_name && <PersonAvatar name={ref.author_name} avatarUrl={ref.author_avatar} kind={ref.author_kind} size={24} className="mt-0.5" />}
      <span className="min-w-0 flex-1">
        <span className="mb-0.5 flex items-center gap-2">
          <span className="min-w-0 truncate text-[13px] leading-5 font-medium text-[var(--on-surface)]">
            {ref.author_name || 'Unknown'}
          </span>
          {ref.space_name && (
            <span className="deft-chip min-w-0 truncate">
              #{ref.space_name}
            </span>
          )}
        </span>
        {ref.message_preview && (
          <span className="block truncate text-[12px] leading-4 text-[var(--outline)]">
            {ref.message_preview}
          </span>
        )}
      </span>
    </>
  );
  // A message this person can open is a button, so the keyboard opens it too.
  if (!href) return <div className={ground}>{body}</div>;
  return (
    <button type="button" onClick={() => onOpen(href)} className={`${ground} transition-colors hover:bg-[var(--bg-hover)]`}>
      {body}
    </button>
  );
}
