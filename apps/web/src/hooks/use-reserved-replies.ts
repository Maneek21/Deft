'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { nextPlacedUnder, reservedReplies, type PlacedAction, type PlacedUnder } from '@/lib/approval-place';

type Placed = ReadonlyMap<string, readonly PlacedAction<{ id: string }>[]>;
type Committed = { key: string; map: PlacedUnder };

const keyOf = (map: PlacedUnder) => [...map].map(([actionId, held]) => `${actionId}>${held.messageId}<${held.sourceId}`).sort().join('|');

/**
 * The agent messages a card that has gone (dismissed or settled elsewhere) still holds for its request, so no other
 * request's card moves into them, and its sibling cards keep sharing them (lib/approval-place.ts, reservedReplies;
 * 170 piece 32, rounds 4 and 5). Read from where each card was drawn in the
 * last committed placement: `listed` is every action the lists hold now, `shown` the messages drawn and not deleted.
 *
 * Returns `reserved` for placeActions, and `commit(placed)`, which the caller runs in an effect after each placement
 * is drawn. Only ids are kept, and only after a commit; nothing is written during a render.
 */
export function useReservedReplies(listed: ReadonlySet<string>, shown: ReadonlySet<string>) {
  const [committed, setCommitted] = useState<Committed>(() => ({ key: '', map: new Map() }));
  const reserved = useMemo(() => reservedReplies(committed.map, listed, shown), [committed, listed, shown]);
  const commit = useCallback((placed: Placed, listedNow: ReadonlySet<string>, shownNow: ReadonlySet<string>) => {
    setCommitted((before) => {
      const map = nextPlacedUnder(placed, before.map, listedNow, shownNow);
      const key = keyOf(map);
      return key === before.key ? before : { key, map };
    });
  }, []);
  return { reserved, commit };
}

/** Commits what is drawn after each placement (see useReservedReplies). */
export function useCommitPlacedUnder(commit: ReturnType<typeof useReservedReplies>['commit'], placed: Placed,
  listed: ReadonlySet<string>, shown: ReadonlySet<string>) {
  useEffect(() => { commit(placed, listed, shown); }, [commit, placed, listed, shown]);
}
