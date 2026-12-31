'use client';

import { Fragment, cloneElement, isValidElement, type ReactNode } from 'react';
import { isActiveNonGuestRole, type CustomEmojiItem } from '@/hooks/use-custom-emoji';
import { forwardedMarkdown } from '@/lib/forwarded-answer';
import { CustomEmojiImage } from './custom-emoji';

export type ChatCustomEmojiContext = {
  byName: ReadonlyMap<string, CustomEmojiItem>;
  sessionScope: string | null;
  role: string | undefined;
};

export type CustomEmojiTextPart =
  | { type: 'text'; value: string }
  | { type: 'emoji'; raw: string; item: CustomEmojiItem };

export const MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE = 24;
export const CUSTOM_SHORTCODE_RE = /(?<![a-zA-Z0-9_]):([a-zA-Z0-9_]+):(?![a-zA-Z0-9_])/g;
const SHORTCODE_TEST_RE = /(?<![a-zA-Z0-9_]):([a-zA-Z0-9_]+):(?![a-zA-Z0-9_])/;
const EMPTY_BY_NAME: ReadonlyMap<string, CustomEmojiItem> = new Map();
const SKIP_TAGS = new Set(['a', 'code', 'pre', 'blockquote']);
export const INLINE_CUSTOM_EMOJI_CLASS =
  'inline-flex items-center justify-center align-baseline leading-none [&>*]:!h-full [&>*]:!w-full [&>*]:!align-baseline';
export const INLINE_CUSTOM_EMOJI_STYLE = {
  width: '1em',
  height: '1em',
  verticalAlign: 'baseline',
} as const;

export const hasCustomShortcodeCandidate = (text: string): boolean =>
  Boolean(text && text.includes(':') && SHORTCODE_TEST_RE.test(text));

export const isUsableCustomEmojiContext = (
  context: ChatCustomEmojiContext | null | undefined,
): context is ChatCustomEmojiContext =>
  Boolean(
    context &&
      context.sessionScope &&
      isActiveNonGuestRole(context.role) &&
      context.byName.size > 0,
  );

export function buildCustomEmojiByName(
  items: readonly CustomEmojiItem[],
): ReadonlyMap<string, CustomEmojiItem> {
  if (items.length === 0) {
    return EMPTY_BY_NAME;
  }
  const byName = new Map<string, CustomEmojiItem>();
  for (const item of items) {
    if (!byName.has(item.name)) {
      byName.set(item.name, item);
    }
  }
  return byName;
}

export function isNonForwardedMessageMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return true;
  }
  const meta = metadata as Record<string, unknown>;
  return (
    meta.is_agent_reply !== true &&
    !meta.forwarded &&
    !meta.forwarded_from &&
    meta.forwarded_answer !== true &&
    meta.kind !== 'system_note'
  );
}

export const isEligibleCustomEmojiMessage = (
  msg: { content: string; is_deleted?: boolean; is_agent?: boolean; metadata?: unknown },
  sender: { kind: string; isAgent: boolean; isDefty: boolean },
): boolean =>
  !msg.is_deleted &&
  !msg.is_agent &&
  sender.kind === 'human' &&
  !sender.isAgent &&
  !sender.isDefty &&
  isNonForwardedMessageMetadata(msg.metadata) &&
  !forwardedMarkdown(msg.content);

export function InlineCustomEmoji({
  emoji,
  context,
}: {
  emoji: CustomEmojiItem;
  context: ChatCustomEmojiContext;
}) {
  return (
    <span
      data-custom-emoji={emoji.name}
      className={INLINE_CUSTOM_EMOJI_CLASS}
      style={INLINE_CUSTOM_EMOJI_STYLE}
    >
      <CustomEmojiImage
        emoji={emoji}
        size={18}
        sessionScope={context.sessionScope}
        role={context.role}
      />
    </span>
  );
}

export function splitCustomEmojiText(
  text: string,
  byName: ReadonlyMap<string, CustomEmojiItem>,
  maxCount = Infinity,
): CustomEmojiTextPart[] {
  if (!text) {
    return [];
  }
  if (byName.size === 0 || !text.includes(':') || maxCount <= 0) {
    return [{ type: 'text', value: text }];
  }
  const parts: CustomEmojiTextPart[] = [];
  let offset = 0;
  let matched = 0;
  for (const match of text.matchAll(new RegExp(CUSTOM_SHORTCODE_RE.source, 'g'))) {
    if (matched >= maxCount) {
      break;
    }
    const item = byName.get(match[1]!);
    if (!item) {
      continue;
    }
    const start = match.index!;
    if (start > offset) {
      parts.push({ type: 'text', value: text.slice(offset, start) });
    }
    parts.push({ type: 'emoji', raw: match[0], item });
    matched += 1;
    offset = start + match[0].length;
  }
  if (parts.length === 0) {
    return [{ type: 'text', value: text }];
  }
  if (offset < text.length) {
    parts.push({ type: 'text', value: text.slice(offset) });
  }
  return parts;
}

export function renderCustomEmojiChildren(
  children: ReactNode,
  context: ChatCustomEmojiContext | null | undefined,
  maxCount = MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
): ReactNode {
  if (!isUsableCustomEmojiContext(context) || maxCount <= 0) {
    return children;
  }
  let remaining = maxCount;
  const visit = (node: ReactNode, prefix: string): ReactNode => {
    if (remaining <= 0) {
      return node;
    }
    if (typeof node === 'string') {
      const parts = splitCustomEmojiText(node, context.byName, remaining);
      let used = 0;
      for (const p of parts) {
        if (p.type === 'emoji') {
          used += 1;
        }
      }
      if (used === 0) {
        return node;
      }
      remaining -= used;
      return parts.map((part, idx) =>
        part.type === 'text' ? (
          part.value
        ) : (
          <InlineCustomEmoji
            key={`${prefix}-${idx}-${part.item.id}`}
            emoji={part.item}
            context={context}
          />
        ),
      );
    }
    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((child, idx) => {
        const mapped = visit(child, `${prefix}-${idx}`);
        if (mapped !== child) {
          changed = true;
        }
        return mapped;
      });
      return changed ? next : node;
    }
    if (
      isValidElement<{
        children?: ReactNode;
        'data-deft-ref-kind'?: unknown;
        'data-deft-display'?: unknown;
        'data-mention-id'?: unknown;
        'data-mention-name'?: unknown;
      }>(node)
    ) {
      if (
        node.type !== Fragment &&
        (typeof node.type !== 'string' ||
          SKIP_TAGS.has(node.type) ||
          node.props['data-deft-ref-kind'] != null ||
          node.props['data-deft-display'] != null ||
          node.props['data-mention-id'] != null ||
          node.props['data-mention-name'] != null ||
          node.props.children === undefined)
      ) {
        return node;
      }
      const next = visit(node.props.children, `${prefix}-${node.type === Fragment ? 'f' : 'e'}`);
      return next === node.props.children
        ? node
        : cloneElement(node, undefined, ...(Array.isArray(next) ? next : [next]));
    }
    return node;
  };
  return visit(children, 'ce');
}
