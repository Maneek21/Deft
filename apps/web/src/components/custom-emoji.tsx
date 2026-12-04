'use client';
import { useEffect, useState } from 'react';
import useSWR from 'swr';
import { api } from '@/lib/api';
import { useSessionCacheScope } from '@/lib/auth-context';

type Emoji = { id: string; name: string; image_url: string };
export function useCustomEmoji() {
  const sessionCacheScope = useSessionCacheScope();
  return useSWR<Emoji[]>(sessionCacheScope ? ['custom-emoji', sessionCacheScope] : null,
    async () => { const response = await api.fetch('/api/emoji'); if (!response.ok) throw new Error('Emoji unavailable'); return response.json(); });
}
export function CustomEmoji({ value }: { value: string }) {
  const { data } = useCustomEmoji();
  const sessionCacheScope = useSessionCacheScope();
  const name = /^:([a-zA-Z0-9_]+):$/.exec(value)?.[1];
  const path = data?.find(emoji => emoji.name === name)?.image_url;
  const [image, setImage] = useState<{ scope: string; path: string; url: string } | null>(null);
  useEffect(() => {
    if (!path || !sessionCacheScope || !/^\/api\/files\/emoji\/[a-zA-Z0-9.-]+$/.test(path)) return;
    let active = true, url: string | undefined;
    void api.fetch(path).then(async response => {
      if (!response.ok || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(response.headers.get('content-type') ?? '')) return;
      const blob = await response.blob();
      if (active) { url = URL.createObjectURL(blob); setImage({ scope: sessionCacheScope, path, url }); }
    }).catch(() => undefined);
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [path, sessionCacheScope]);
  return image && image.scope === sessionCacheScope && image.path === path
    ? <img src={image.url} alt={value} title={value} className="inline-block h-[1.2em] w-[1.2em] object-contain align-middle" /> : <>{value}</>;
}
