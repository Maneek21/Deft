/**
 * Process-wide PostgreSQL connection budget for a fully enabled App Host.
 *
 * The bounded pools isolate slow or privileged App work, but isolation must
 * not let their combined maxima exhaust a small self-hosted PostgreSQL. Keep
 * the total at or below 18 so a 20-connection server retains two operator and
 * recovery slots even when every optional App plane is enabled at once.
 * The single short-lived schema-health connection uses a recovery slot;
 * at least one operator slot remains while a health probe is in progress.
 */
export const APP_DATABASE_POOL_BUDGET = Object.freeze({
  minimum_server_connections: 20,
  reserved_connections: 2,
  ordinary: 4,
  advisory: 2,
  automation_scan: 1,
  experience_read: 2,
  experience_human_action: 2,
  private_search: 1,
  attachment_runtime: 2,
  attachment_cleanup: 1,
  native_execution: 1,
  resource_sync_claim: 1,
  run_maintenance: 1,
});

const poolMaxima = [
  APP_DATABASE_POOL_BUDGET.ordinary,
  APP_DATABASE_POOL_BUDGET.advisory,
  APP_DATABASE_POOL_BUDGET.automation_scan,
  APP_DATABASE_POOL_BUDGET.experience_read,
  APP_DATABASE_POOL_BUDGET.experience_human_action,
  APP_DATABASE_POOL_BUDGET.private_search,
  APP_DATABASE_POOL_BUDGET.attachment_runtime,
  APP_DATABASE_POOL_BUDGET.attachment_cleanup,
  APP_DATABASE_POOL_BUDGET.native_execution,
  APP_DATABASE_POOL_BUDGET.resource_sync_claim,
  APP_DATABASE_POOL_BUDGET.run_maintenance,
] as const;

export const APP_DATABASE_POOL_MAX_CONNECTIONS = poolMaxima.reduce((sum, value) => sum + value, 0);

/**
 * The job queue's LISTEN connection (queue-wake.ts): its own client, outside
 * every pool above (db.ts connectQueueWakeListener), so the four ordinary
 * request connections all keep serving queries. It is opened only when the
 * server's max_connections, read once at start, is at least 21: the pools'
 * 18 plus this one still leave the two operator and recovery slots. Below
 * that, or when the setting cannot be read, there is no listener and the
 * worker keeps the old 1 s polling.
 */
export const QUEUE_WAKE_LISTENER_CONNECTIONS = Object.freeze({
  pool: 'dedicated',
  connections: 1,
  minimum_server_connections: 21,
} as const);

/**
 * The process that makes a download of a person's data (member-exports.ts):
 * one connection of its own, one process at a time on the whole server, open
 * only while it reads. With the pools and the listener it takes one of the two
 * kept slots, as the schema-health check does; at least one operator slot
 * remains.
 */
export const MEMBER_EXPORT_CONNECTIONS = Object.freeze({ pool: 'separate process', connections: 1 } as const);

/** Whether a max_connections value (as SHOW returns it) leaves room for the listener. */
export function queueWakeListenerFits(maxConnections: unknown): boolean {
  const text = typeof maxConnections === 'number' ? String(maxConnections)
    : typeof maxConnections === 'string' ? maxConnections.trim() : '';
  if (!/^\d{1,9}$/.test(text)) return false;
  return Number(text) >= QUEUE_WAKE_LISTENER_CONNECTIONS.minimum_server_connections;
}

if (APP_DATABASE_POOL_MAX_CONNECTIONS + QUEUE_WAKE_LISTENER_CONNECTIONS.connections
  > QUEUE_WAKE_LISTENER_CONNECTIONS.minimum_server_connections - APP_DATABASE_POOL_BUDGET.reserved_connections) {
  throw new Error('The queue wake listener must leave the operator and recovery connections free');
}

if (APP_DATABASE_POOL_MAX_CONNECTIONS + MEMBER_EXPORT_CONNECTIONS.connections > APP_DATABASE_POOL_BUDGET.minimum_server_connections - 1
  || APP_DATABASE_POOL_MAX_CONNECTIONS + QUEUE_WAKE_LISTENER_CONNECTIONS.connections + MEMBER_EXPORT_CONNECTIONS.connections
    > QUEUE_WAKE_LISTENER_CONNECTIONS.minimum_server_connections - 1) {
  throw new Error('The process that makes a download must leave an operator connection free');
}

if (APP_DATABASE_POOL_MAX_CONNECTIONS
  > APP_DATABASE_POOL_BUDGET.minimum_server_connections - APP_DATABASE_POOL_BUDGET.reserved_connections) {
  throw new Error('App database pool budget exceeds the supported PostgreSQL connection floor');
}
