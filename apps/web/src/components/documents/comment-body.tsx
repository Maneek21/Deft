'use client';

// A document comment's body as the viewer reads it (6b final review I3): S1's
// editor JSON, a line per text block, with each native mention drawn by the
// authorised renderer, NativeReferenceChip. The chip asks the server what the
// viewer may see (POST /api/native-mentions/resolve), so a person is named only
// for someone the people rule lets see them, and anyone else reads as the
// chip's neutral "Unavailable reference". Nothing a body stores beside the
// mention's kind and id (a name, say) is ever shown.

import { Fragment, type CSSProperties, type ReactNode } from 'react';
import { embedPlainLink } from '@deft/doc-schema/embeds';
import { NativeMentionKindSchema } from '@deft/shared/native-mentions';
import { ResourceOpaqueIdSchema } from '@deft/shared/resources';
import { NativeReferenceChip } from '@/components/native-reference-chip';

type BodyNode = { type?: unknown; text?: unknown; attrs?: Record<string, unknown> | null; content?: unknown };

const INLINE = new Set(['text', 'hardBreak', 'nativeMention']);
const childrenOf = (node: BodyNode): BodyNode[] =>
  (Array.isArray(node.content) ? node.content : []).filter((child): child is BodyNode => !!child && typeof child === 'object');

/** The body's lines, each its inline nodes (the lines lib/suggestion-review.ts's blockText reads): empty ones dropped. */
function bodyLines(node: BodyNode, out: BodyNode[][] = []): BodyNode[][] {
  const embed = embedPlainLink({ type: String(node.type), attrs: node.attrs });
  if (embed) {
    out.push([{ type: 'text', text: `${embed.text}: ${embed.href}` }]);
    return out;
  }
  if (node.type === 'image') {
    if (typeof node.attrs?.alt === 'string' && node.attrs.alt) out.push([{ type: 'text', text: node.attrs.alt }]);
    return out;
  }
  const children = childrenOf(node);
  if (children.length > 0 && children.every((child) => INLINE.has(String(child.type)))) {
    out.push(children);
    return out;
  }
  for (const child of children) bodyLines(child, out);
  return out;
}

function Inline({ node }: { node: BodyNode }): ReactNode {
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : null;
  if (node.type === 'hardBreak') return <br />;
  if (node.type === 'nativeMention') {
    const kind = NativeMentionKindSchema.safeParse(node.attrs?.kind);
    const id = ResourceOpaqueIdSchema.safeParse(node.attrs?.id);
    return kind.success && id.success ? <NativeReferenceChip kind={kind.data} id={id.data} /> : null;
  }
  return null;
}

export function CommentBody({ body, id, className, style }: {
  body: unknown;
  /** The thread's or the reply's id, on `data-comment-body`. */
  id?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const lines = body && typeof body === 'object' ? bodyLines(body as BodyNode) : [];
  return (
    <div data-comment-body={id} className={className} style={style}>
      {lines.map((line, index) => (
        <p key={index}>{line.map((node, at) => <Fragment key={at}><Inline node={node} /></Fragment>)}</p>
      ))}
    </div>
  );
}
