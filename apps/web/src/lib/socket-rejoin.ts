type Listens = { on: (event: string, listener: () => void) => unknown; off: (event: string, listener: () => void) => unknown };

/**
 * Calls `again` once the server has this connection in its rooms again after it was lost: what was sent in between never
 * arrives. After a restart every tab comes back at about the same time, so the calls are spread over `spreadMs`.
 */
export function onRejoined(socket: Listens, again: () => void, spreadMs = 3_000): () => void {
  let lost = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dropped = () => { lost = true; clearTimeout(timer); };
  const joined = () => {
    if (!lost) return;
    lost = false;
    timer = setTimeout(again, Math.random() * spreadMs);
  };
  socket.on('disconnect', dropped);
  socket.on('presence:init', joined);
  return () => {
    clearTimeout(timer);
    socket.off('disconnect', dropped);
    socket.off('presence:init', joined);
  };
}
