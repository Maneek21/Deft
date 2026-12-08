export type WikiDetailSnapshot<T> =
  | { slug: string; status: 'loading'; detail: null }
  | { slug: string; status: 'ready'; detail: T }
  | { slug: string; status: 'not_found'; detail: null }
  | { slug: string; status: 'error'; detail: null };

export function wikiDetailFailureStatus(httpStatus: number): 'not_found' | 'error' {
  return httpStatus === 404 || httpStatus === 403 ? 'not_found' : 'error';
}

export function loadWikiDetail<T>(input: {
  slug: string;
  request: (slug: string, signal: AbortSignal) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  publish: (state: WikiDetailSnapshot<T>) => void;
}) {
  const controller = new AbortController();
  input.publish({ slug: input.slug, status: 'loading', detail: null });

  const finished = (async () => {
    try {
      const response = await input.request(input.slug, controller.signal);
      if (controller.signal.aborted) return;
      if (!response.ok) {
        input.publish({ slug: input.slug, status: wikiDetailFailureStatus(response.status), detail: null });
        return;
      }
      const payload = (await response.json()) as T;
      if (controller.signal.aborted) return;
      input.publish({ slug: input.slug, status: 'ready', detail: payload });
    } catch {
      if (controller.signal.aborted) return;
      input.publish({ slug: input.slug, status: 'error', detail: null });
    }
  })();

  return { dispose: () => controller.abort(), finished };
}
