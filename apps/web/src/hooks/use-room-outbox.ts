'use client';

import { useLayoutEffect, useMemo, useReducer } from 'react';
import { outboxSession, roomOutbox, type OutboxRow, type RoomOutbox } from '@/lib/room-outbox';

/** The room's outbox (lib/room-outbox.ts). The caller is drawn again when it changes. */
export function useRoomOutbox<T extends OutboxRow>(scope: string | null, spaceId: string): RoomOutbox<T> {
  const [, redraw] = useReducer((times: number) => times + 1, 0);
  const session = outboxSession();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- another session's is another outbox
  const outbox = useMemo(() => roomOutbox<T>(scope, spaceId), [scope, spaceId, session]);
  const drawn = outbox.read();
  useLayoutEffect(() => outbox.listen(redraw, () => {}), [outbox]);
  // Changed between this draw and the line above.
  useLayoutEffect(() => { if (outbox.read() !== drawn) redraw(); });
  return outbox;
}
