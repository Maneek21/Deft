'use client';

import { useState, type CSSProperties } from 'react';
import { Plug } from 'lucide-react';
import { useAvatarPhoto } from '@/lib/avatar-photos';
import { BrandSlash } from './brand/brand-slash';

type PersonAvatarProps = {
  name?: string | null;
  avatarUrl?: string | null;
  /** The sender's kind from the server: `agent` is a square, `system` a channel webhook, anything else a person. */
  kind?: string | null;
  size?: number;
  fontSize?: number;
  className?: string;
  style?: CSSProperties;
  /** Only where no name is written beside the avatar: its name, also shown on hover. */
  title?: string;
  /** The letters shown (at most two); the name's first letter when not given. */
  initials?: string;
  /**
   * Only where no name is written beside the avatar: its name for assistive
   * technology. With neither this nor `title` the avatar is decoration, so a
   * row never says a name twice.
   */
  ariaLabel?: string;
  /** Defty itself: compare the id with `org.defty_user_id`, never the name. */
  isDefty?: boolean;
};

const MIN_LETTER_PX = 11;
/** Below this size a square shows the slash alone. */
const SLASH_ALONE_BELOW_PX = 24;
const TINTS = [1, 2, 3, 4, 5, 6] as const;

const graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** The first `count` whole characters as a reader sees them, in capitals where the script has them. */
function firstCharacters(text: string, count: number): string {
  const characters = graphemes ? Array.from(graphemes.segment(text), (part) => part.segment) : Array.from(text);
  return characters.slice(0, count).map((character) => {
    const capital = character.toUpperCase();
    // Some capitals are two letters (ß becomes SS): keep the one that was written.
    return Array.from(capital).length > Array.from(character).length ? character : capital;
  }).join('');
}

/** The same tint for the same name, everywhere. */
function tintOf(name: string) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return TINTS[Math.abs(hash) % TINTS.length]!;
}

/**
 * Who this is, at a glance: a person is a circle, an agent a rounded square
 * with Deft's slash and its initial, Defty that square reversed, and a channel
 * webhook a plug. An agent's own picture is cropped to the square. Beside a
 * written name it is silent; give `title` or `ariaLabel` where it stands alone.
 */
export function PersonAvatar({
  name,
  avatarUrl,
  kind,
  size = 32,
  fontSize,
  className = '',
  style,
  title,
  initials,
  ariaLabel,
  isDefty = false,
}: PersonAvatarProps) {
  const label = name?.trim() || 'User';
  const isAgent = isDefty || kind === 'agent';
  const spoken = ariaLabel ?? title;
  const who = isDefty ? 'defty' : isAgent ? 'agent' : kind === 'system' ? 'webhook' : 'person';
  const isWebhook = !isAgent && kind === 'system';
  const shape = !isAgent ? 'rounded-full' : size < 32 ? 'rounded-[6px]' : 'rounded-[10px]';
  // As drawn: 14px beside the slash in a 32px square, 12px in a 32px circle.
  const letterSize = Math.max(MIN_LETTER_PX, isAgent ? Math.round(size * 0.44) : fontSize ?? Math.round(size * 0.38));

  const photo = useAvatarPhoto(avatarUrl);
  // A picture that cannot be shown leaves the initials; another picture is tried afresh.
  const [broken, setBroken] = useState<string | null>(null);

  if (photo && photo !== broken) {
    return (
      <img
        src={photo}
        onError={() => setBroken(photo)}
        alt={spoken ?? ''}
        title={title}
        aria-hidden={spoken ? undefined : true}
        data-avatar={who}
        className={`${shape} object-cover flex-shrink-0 ${className}`}
        style={{ width: size, height: size, fontSize: letterSize, ...style }}
      />
    );
  }

  const slashAlone = isAgent && size < SLASH_ALONE_BELOW_PX;
  const tint = tintOf(label);
  const colours: CSSProperties = isDefty ? { background: 'var(--defty-square-bg)', color: 'var(--defty-square-fg)' }
    : isAgent ? { background: 'var(--agent-square-bg)', color: 'var(--agent-square-fg)' }
      : isWebhook ? { background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }
        : { background: `var(--person-tint-${tint}-bg)`, color: `var(--person-tint-${tint}-fg)` };

  return (
    <div
      title={title}
      role={spoken ? 'img' : undefined}
      aria-label={spoken}
      aria-hidden={spoken ? undefined : true}
      data-avatar={who}
      className={`${shape} flex items-center justify-center ${isAgent ? 'font-medium' : 'font-semibold'} flex-shrink-0 ${className}`}
      style={{
        width: size,
        height: size,
        // The slash is as tall as the text size, so alone it fills the square.
        fontSize: slashAlone ? Math.round(size * 0.5) : letterSize,
        ...(isAgent ? { fontFamily: 'var(--font-mono)', lineHeight: 1 } : {}),
        ...colours,
        ...style,
      }}
    >
      {isAgent ? (
        <>
          <BrandSlash className="flex-shrink-0" />
          {!slashAlone && <span>{firstCharacters(label, 1)}</span>}
        </>
      ) : isWebhook ? (
        <Plug size={Math.max(12, Math.round(size * 0.5))} strokeWidth={1.7} aria-hidden="true" />
      ) : (
        firstCharacters(initials?.trim() || label, initials?.trim() ? 2 : 1)
      )}
    </div>
  );
}
