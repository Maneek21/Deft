'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { asksForAnswer, EVENT_ANSWERS, eventAnswer, eventNoticeRow, sendEventAnswer, type EventAnswer } from '@/lib/event-reply';
import { meetingButton } from '@/lib/meeting-link';
import { MeetingLinkButton } from './meeting-link-button';
import type { AttentionItem } from '@/hooks/use-attention';

/** Yes, Maybe and No to an event, for the reader alone. The chosen one stays pressed and can be changed. */
export function EventReply({ eventId, title, answer, onAnswered }: {
  eventId: string; title: string; answer: EventAnswer | null; onAnswered: (answer: EventAnswer) => void;
}) {
  const [sending, setSending] = useState<EventAnswer | null>(null);
  const [failed, setFailed] = useState<{ text: string } | null>(null);
  const failedRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (failed) failedRef.current?.scrollIntoView({ block: 'nearest' }); }, [failed]);

  const press = async (next: EventAnswer) => {
    if (sending) return;
    setSending(next);
    setFailed(null);
    const problem = await sendEventAnswer(api, eventId, next);
    setSending(null);
    if (problem) setFailed({ text: problem });
    else onAnswered(next);
  };

  const shown = sending ?? answer;
  return (
    <div>
      {/* Not turned off while one is sent, so the keyboard keeps its place. */}
      <div role="group" aria-label={`Your answer to ${title}`} aria-busy={sending !== null || undefined} className="flex flex-wrap items-center gap-2">
        {EVENT_ANSWERS.map(({ value, label }) => (
          <button key={value} type="button" data-row-action={`answer-${value}`} aria-pressed={shown === value} aria-disabled={sending !== null || undefined}
            data-active={shown === value ? 'true' : undefined} onClick={() => { void press(value); }} className="deft-pill">
            {label}
          </button>
        ))}
      </div>
      {failed && <p ref={failedRef} role="alert" className="mt-1 text-[12px] leading-4" style={{ color: 'var(--error)' }}>{failed.text}</p>}
    </div>
  );
}

/** What an event's inbox row shows beside its stored text: its time in the reader's zone, and the three answers while they count, with a guest's way into the meeting. */
export function eventRowParts(item: AttentionItem, onDone: () => void) {
  const display = eventNoticeRow(item);
  if (!display) return {};
  const { event_title: title, reply } = item.metadata;
  const place = item.meeting;
  const meeting = place && meetingButton('url' in place ? { metadata: { hangoutLink: place.url } } : { metadata: {}, meeting_channel: place.channel });
  return {
    display,
    actions: asksForAnswer(item) ? (
      <div className="mt-1.5 pb-1">
        <EventReply eventId={item.source_id} title={typeof title === 'string' ? title : item.title} answer={eventAnswer(reply)} onAnswered={onDone} />
        {meeting && <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2.5"><MeetingLinkButton meeting={meeting} /></div>}
      </div>
    ) : undefined,
  };
}
