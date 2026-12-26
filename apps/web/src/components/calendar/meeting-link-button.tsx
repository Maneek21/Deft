import Link from 'next/link';
import type { MeetingButton } from '@/lib/meeting-link';

/** The one button into a meeting, which says where it goes; plain words for a channel the reader can't open. */
export function MeetingLinkButton({ meeting }: { meeting: MeetingButton }) {
  if (meeting.kind === 'closed') return <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>In a channel you can&apos;t open</p>;
  if (meeting.kind === 'channel') {
    return <Link href={meeting.href} className="deft-btn deft-btn-secondary deft-btn-sm min-w-0 max-w-full"><span className="truncate">{meeting.label}</span></Link>;
  }
  return (
    <>
      <a href={meeting.href} target="_blank" rel="noopener noreferrer" className="deft-btn deft-btn-secondary deft-btn-sm">
        {meeting.label}
        {meeting.site && <span className="sr-only"> on {meeting.site}</span>}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      {meeting.site && <span aria-hidden="true" className="min-w-0 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{meeting.site}</span>}
    </>
  );
}
