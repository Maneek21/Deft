import { Fragment } from 'react';
import { quoteParts } from '@/lib/message-presentation';
import { NativeReferenceName } from './native-reference-chip';

/** The words of a quote above the message box, with the names this person may read. */
export function QuotedWords({ content }: { content: string }) {
  return <>{quoteParts(content).map((part, i) => (
    <Fragment key={i}>{typeof part === 'string' ? part : <NativeReferenceName kind={part.kind} id={part.id} quoted />}</Fragment>
  ))}</>;
}
