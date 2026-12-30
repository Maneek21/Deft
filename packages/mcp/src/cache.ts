import type { MCPTool, MCPToolDiscovery } from "./types.js";

interface CacheEntry {
  tools: MCPTool[];
  providerTools?: MCPToolDiscovery["providerTools"];
  cachedAt: number;
}

/**
 * In-memory cache for discovered MCP tools.
 * Default TTL is 5 minutes. Keyed by connection ID.
 */
export class ToolCache {
  private cache = new Map<string, CacheEntry>();
  private ttlMs: number;
  private maxEntries: number;

  constructor(ttlMs: number = 5 * 60 * 1000, maxEntries: number = 500) {
    this.ttlMs = ttlMs;
    this.maxEntries = Math.max(1, maxEntries);
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.cache) {
      if (now - entry.cachedAt > this.ttlMs) {
        this.cache.delete(key);
      }
    }
  }

  private enforceBound(now: number): void {
    if (this.cache.size <= this.maxEntries) return;
    this.pruneExpired(now);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /**
   * Get cached tools for a connection. Returns undefined if cache miss or expired.
   */
  get(connectionId: string): MCPTool[] | undefined {
    const entry = this.cache.get(connectionId);
    if (!entry) return undefined;

    if (Date.now() - entry.cachedAt > this.ttlMs) {
      this.cache.delete(connectionId);
      return undefined;
    }

    // Refresh insertion order for LRU eviction.
    this.cache.delete(connectionId);
    this.cache.set(connectionId, entry);
    return entry.tools;
  }

  /** Get the paired legacy/provider projection when this cache entry was
   * populated from one listTools response. */
  getDiscovery(connectionId: string): MCPToolDiscovery | undefined {
    const tools = this.get(connectionId);
    if (!tools) return undefined;
    const entry = this.cache.get(connectionId);
    if (!entry?.providerTools) return undefined;
    return { tools, providerTools: entry.providerTools };
  }

  /**
   * Cache tools for a connection.
   */
  set(connectionId: string, tools: MCPTool[]): void {
    const now = Date.now();
    this.cache.delete(connectionId);
    this.cache.set(connectionId, {
      tools,
      cachedAt: now,
    });
    this.enforceBound(now);
  }

  setDiscovery(connectionId: string, discovery: MCPToolDiscovery): void {
    const now = Date.now();
    this.cache.delete(connectionId);
    this.cache.set(connectionId, {
      tools: discovery.tools,
      providerTools: discovery.providerTools,
      cachedAt: now,
    });
    this.enforceBound(now);
  }

  /**
   * Invalidate cache for a specific connection.
   */
  invalidate(connectionId: string): void {
    this.cache.delete(connectionId);
  }

  /**
   * Clear all cached entries.
   */
  clear(): void {
    this.cache.clear();
  }
}
