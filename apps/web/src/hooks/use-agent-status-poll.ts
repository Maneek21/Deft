import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { getSocket } from '@/lib/socket';

/** Wait between completed reads. While hidden there is no timer or request to resume. */
export function useAgentStatusPoll(read: (signal: AbortSignal) => Promise<void>, delay: number, immediate: boolean) {
  const refresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    const stop = () => {
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const check = async () => {
      if (document.hidden || pending) return;
      clearTimeout(timer);
      const request = new AbortController();
      pending = request;
      try {
        await read(request.signal);
      } finally {
        if (!request.signal.aborted) {
          pending = undefined;
          if (!document.hidden) timer = setTimeout(check, delay);
        }
      }
    };
    const changed = () => { if (document.hidden) stop(); else void check(); };
    refresh.current = () => {
      if (document.hidden) return;
      // A burst of disconnects needs one fresh response, even if an older read is still in flight.
      stop();
      timer = setTimeout(check, 80);
    };
    document.addEventListener('visibilitychange', changed);
    if (!document.hidden) {
      if (immediate) void check();
      else timer = setTimeout(check, delay);
    }
    return () => {
      refresh.current = null;
      document.removeEventListener('visibilitychange', changed);
      stop();
    };
  }, [read, delay, immediate]);
  return useCallback(() => refresh.current?.(), []);
}

/** Keep the list and sidebar in step with the program's own disconnect notice. */
export function useAgentListPoll<T extends { id: string }>(
  read: (signal: AbortSignal) => Promise<void>, setRows: Dispatch<SetStateAction<T[]>>, delay: number,
) {
  const refresh = useAgentStatusPoll(read, delay, true);
  useEffect(() => {
    const token = window.localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onPresence = (event: { employee_id: string; status: string; last_seen_at: string }) => {
      if (event.status === 'disconnected') refresh();
      setRows(current => current.map(employee => employee.id === event.employee_id
        ? { ...employee, channel_status: event.status, channel_last_seen_at: event.last_seen_at }
        : employee));
    };
    socket.on('agent:presence', onPresence);
    return () => { socket.off('agent:presence', onPresence); };
  }, [refresh, setRows]);
}
