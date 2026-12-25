'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { loadPartOnce } from '@/lib/load-part';
import { MESSAGE_TEXT } from './message-text';

type Markdown = typeof import('./native-mention-markdown').NativeMentionMarkdown;
let Loaded: Markdown | null = null;
const fetchMarkdown = loadPartOnce(async () => { Loaded = (await import('./native-mention-markdown')).NativeMentionMarkdown; });

/**
 * What an agent wrote in a comment, drawn as its chat messages are. The formatter is fetched with the first such
 * comment; `asWritten` stands until it is there. A picture from another site is a link, so that site is not asked.
 */
export function AgentCommentText({ content, asWritten }: { content: string; asWritten: ReactNode }) {
  const [, setReady] = useState(Loaded !== null);
  useEffect(() => {
    let gone = false;
    if (!Loaded) fetchMarkdown().then(() => { if (!gone) setReady(true); }, () => {});
    return () => { gone = true; };
  }, []);
  return Loaded
    ? <div className={MESSAGE_TEXT}><div className="message-content"><Loaded content={content} chat linkifyTasks broadcasts={false} ownPicturesOnly /></div></div>
    : asWritten;
}
