'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { OctagonMinus } from 'lucide-react';
import { api } from '@/lib/api';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import {
  ALLOWED_CUSTOM_EMOJI_TYPES,
  CUSTOM_EMOJI_MAX_BYTES,
  isActiveNonGuestRole,
  isValidCustomEmojiImageUrl,
  parseCustomEmojiToken,
  type CustomEmojiItem,
} from '@/hooks/use-custom-emoji';

const UnavailableCustomEmoji = ({ size }: { size: number }) => (
  <span
    role="img"
    aria-label="Unavailable emoji"
    title="Unavailable emoji"
    className="inline-flex flex-shrink-0 items-center justify-center rounded-[var(--radius-sm)] align-middle"
    style={{
      width: size,
      height: size,
      color: 'var(--outline)',
      background: 'var(--surface-container)',
    }}
  >
    <OctagonMinus size={Math.max(12, size - 4)} strokeWidth={1.7} aria-hidden />
  </span>
);

export function CustomEmojiImage({
  emoji,
  size = 20,
  sessionScope,
  role,
}: {
  emoji: CustomEmojiItem;
  size?: 18 | 20;
  sessionScope: string | null;
  role: string | undefined;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const urlRef = useRef<string | null>(null);
  const transientRef = useRef(false);

  const revoke = useCallback(() => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
  }, []);

  useEffect(() => {
    void retryTick;
    revoke();
    setSrc(null);
    transientRef.current = false;
    if (
      !sessionScope ||
      !isActiveNonGuestRole(role) ||
      !isValidCustomEmojiImageUrl(emoji.image_url) ||
      getActiveSessionCacheScope() !== sessionScope
    ) {
      setFailed(true);
      return;
    }
    setFailed(false);
    const controller = new AbortController();
    let active = true;
    const stale = () =>
      !active ||
      controller.signal.aborted ||
      getActiveSessionCacheScope() !== sessionScope;
    void (async () => {
      try {
        const res = await api.fetch(emoji.image_url, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (stale()) {
          await res.body?.cancel?.().catch(() => {});
          return;
        }
        const ct = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        if (!res.ok || !ALLOWED_CUSTOM_EMOJI_TYPES.has(ct)) {
          transientRef.current = !res.ok && (res.status === 429 || res.status >= 500);
          await res.body?.cancel?.().catch(() => {});
          setFailed(true);
          return;
        }
        const blob = await res.blob();
        if (stale()) {
          return;
        }
        const bt = blob.type.split(';')[0]!.trim().toLowerCase();
        if (
          blob.size <= 0 ||
          blob.size > CUSTOM_EMOJI_MAX_BYTES ||
          (bt && !ALLOWED_CUSTOM_EMOJI_TYPES.has(bt))
        ) {
          setFailed(true);
          return;
        }
        urlRef.current = URL.createObjectURL(blob);
        setSrc(urlRef.current);
      } catch {
        if (active && !controller.signal.aborted) {
          transientRef.current = true;
          setFailed(true);
        }
      }
    })();
    return () => {
      active = false;
      controller.abort();
      revoke();
    };
  }, [emoji.image_url, sessionScope, role, retryTick, revoke]);

  useEffect(() => {
    if (!failed || !transientRef.current) {
      return;
    }
    const retry = () => setRetryTick((n) => n + 1);
    window.addEventListener('focus', retry, { once: true });
    return () => window.removeEventListener('focus', retry);
  }, [failed]);

  if (failed) {
    return <UnavailableCustomEmoji size={size} />;
  }
  if (!src) {
    return (
      <span
        aria-hidden="true"
        className="inline-block flex-shrink-0 rounded-[var(--radius-sm)] align-middle"
        style={{ width: size, height: size, background: 'var(--surface-container)' }}
      />
    );
  }
  return (
    <img
      src={src}
      alt={`:${emoji.name}:`}
      width={size}
      height={size}
      draggable={false}
      className="inline-block flex-shrink-0 object-contain align-middle"
      style={{ width: size, height: size }}
      onError={() => {
        transientRef.current = false;
        revoke();
        setSrc(null);
        setFailed(true);
      }}
    />
  );
}

export function CustomEmojiReaction({
  token,
  customById,
  size = 18,
  sessionScope,
  role,
}: {
  token: string;
  customById: ReadonlyMap<string, CustomEmojiItem> | undefined;
  size?: 18 | 20;
  sessionScope: string | null;
  role: string | undefined;
}) {
  const id = parseCustomEmojiToken(token);
  if (!id) {
    return null;
  }
  const item = sessionScope && isActiveNonGuestRole(role) ? customById?.get(id) : undefined;
  return item ? (
    <CustomEmojiImage
      emoji={item}
      size={size}
      sessionScope={sessionScope}
      role={role}
    />
  ) : (
    <UnavailableCustomEmoji size={size} />
  );
}
