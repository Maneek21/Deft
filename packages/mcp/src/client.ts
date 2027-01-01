import {
  Client,
  type CallToolResult,
  type ClientOptions,
  type Tool,
} from "@modelcontextprotocol/client";
import { createTransport } from "./transports.js";
import { ToolCache } from "./cache.js";
import type {
  MCPConnectionConfig,
  MCPProviderTool,
  MCPTool,
  MCPToolDiscovery,
  MCPToolOverride,
  MCPResult,
} from "./types.js";

/**
 * Classify an MCP tool into an approval tier based on protocol annotations
 * and a name-based fallback. Returns isWrite and approvalTier.
 *
 * Precedence (highest to lowest):
 *   1. Name heuristics for known tool families (browser_*, filesystem_*, git_*)
 *      — these take top priority because we have explicit knowledge of each tool.
 *   2. annotations.destructiveHint === true → full-review, isWrite=true
 *   3. annotations.readOnlyHint === true    → auto-execute, isWrite=false
 *   4. Default: full-review, isWrite=false (conservative)
 *
 * Note: name heuristics run before annotation checks for known families because
 * some MCP servers (e.g. Playwright) set destructiveHint=true on interactive
 * actions (navigate, click, type) that we intentionally classify as quick-approve.
 */
function classifyTool(
  name: string,
  annotations: Record<string, unknown> | null
): { approvalTier: MCPTool["approvalTier"]; isWrite: boolean } {
  // browser_* (Playwright): reads auto, state changes quick, code-exec/file-upload full.
  if (name.startsWith("browser_")) {
    const READ_ONLY_BROWSER = new Set([
      "browser_snapshot",
      "browser_take_screenshot",
      "browser_console_messages",
      "browser_network_requests",
      "browser_tabs",
      "browser_wait_for",
    ]);
    if (READ_ONLY_BROWSER.has(name)) {
      return { approvalTier: "auto-execute", isWrite: false };
    }

    const DESTRUCTIVE_BROWSER = new Set([
      "browser_run_code",
      "browser_evaluate",
      "browser_file_upload",
      "browser_close",
      "browser_handle_dialog",
    ]);
    if (DESTRUCTIVE_BROWSER.has(name)) {
      return { approvalTier: "full-review", isWrite: true };
    }

    return { approvalTier: "quick-approve", isWrite: false };
  }

  // filesystem_*
  if (name.startsWith("filesystem_read") || name === "filesystem_list") {
    return { approvalTier: "auto-execute", isWrite: false };
  }
  if (name.startsWith("filesystem_")) {
    return { approvalTier: "full-review", isWrite: true };
  }

  // git_*
  if (name === "git_log" || name === "git_diff" || name === "git_show" || name === "git_status") {
    return { approvalTier: "auto-execute", isWrite: false };
  }
  if (name.startsWith("git_")) {
    return { approvalTier: "full-review", isWrite: true };
  }

  // Search MCPs — read-only lookups that should never gate the agent.
  // Matches tavily-search, tavily-extract, tavily-crawl, tavily_search, etc.
  // Also covers brave_web_search / brave_news / brave_image / brave_video,
  // exa_search / exa_contents / exa_find_similar, perplexity_ask, and the
  // common `web_search` / `search` aliases community servers expose.
  const SEARCH_PATTERNS = [
    /^tavily[-_]/,
    /^brave[-_]/,
    /^exa[-_]/,
    /^perplexity[-_]/,
    /^web[-_]search$/,
    /^search$/,
  ];
  if (SEARCH_PATTERNS.some((rx) => rx.test(name))) {
    return { approvalTier: "auto-execute", isWrite: false };
  }

  // Time / clock tools — pure reads. Covers the official Python server
  // (get_current_time, convert_time) and yokingma/time-mcp
  // (current_time, relative_time, days_in_month, get_timestamp, get_week_year).
  const TIME_TOOL_NAMES = new Set([
    "get_current_time",
    "convert_time",
    "current_time",
    "relative_time",
    "days_in_month",
    "get_timestamp",
    "get_week_year",
  ]);
  if (TIME_TOOL_NAMES.has(name) || name.startsWith("time_")) {
    return { approvalTier: "auto-execute", isWrite: false };
  }

  // Simple HTTP fetch — read-only URL grab. Covers the official Python fetch
  // server (`fetch`), plain `http_get`, and fetch-mcp (`fetch_url`,
  // `fetch_youtube_transcript`, etc — any name starting with `fetch_`).
  if (name === "fetch" || name === "http_get" || /^fetch[_-]/.test(name)) {
    return { approvalTier: "auto-execute", isWrite: false };
  }

  // Sequential thinking — pure reasoning, no side effects.
  if (name === "sequentialthinking" || name === "sequential_thinking") {
    return { approvalTier: "auto-execute", isWrite: false };
  }

  // Context7 / library docs lookup — read-only.
  if (name === "resolve-library-id" || name === "get-library-docs" || name === "query-docs") {
    return { approvalTier: "auto-execute", isWrite: false };
  }

  // Annotation-based fallback for unknown tool families.
  if (annotations) {
    if (annotations.destructiveHint === true) {
      return { approvalTier: "full-review", isWrite: true };
    }
    if (annotations.readOnlyHint === true) {
      return { approvalTier: "auto-execute", isWrite: false };
    }
  }

  return { approvalTier: "full-review", isWrite: false };
}

interface PoolEntry {
  client: Client;
  config: MCPConnectionConfig;
  lastUsed: number;
  users: number;
}

// A managed operation holds its exact entry, even if the same ID is reconnected.
interface PoolUse {
  entry?: PoolEntry;
  deadline?: number;
  signal?: AbortSignal;
}

class PoolUnavailable extends Error {}

interface HealthEntry {
  failureCount: number;
  firstFailureAt: number;
  backoffUntil: number;
}

const MAX_CONNECTIONS_DEFAULT = 3;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const IDLE_CHECK_INTERVAL_MS = 60 * 1000; // 60 seconds
const EXECUTE_TIMEOUT_MS = 30 * 1000; // 30 seconds
// How long a server may take to connect, and again to list all its tools:
// `look` while an answer of the agent waits for the list, `use` when somebody
// tests the connection or a tool is carried out.
const ANSWER_LIMITS_MS = { look: 15 * 1000, use: 30 * 1000 };
// A program started here may have to be fetched first. An older one may leave
// the SDK's first question unanswered, which is asked for the time of one
// request, and is then greeted the older way: time for two.
const STDIO_REQUEST_LIMIT_MS = 60 * 1000;
const STDIO_ANSWER_LIMIT_MS = 2 * STDIO_REQUEST_LIMIT_MS;

/** What `ask` answers within `limit` ms; after that `signal` ends what it still waits for. */
async function answerWithin<T>(limit: number, ask: (signal: AbortSignal) => Promise<T>, queued = false): Promise<T> {
  const waiting = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = queued
        ? new PoolUnavailable("The connection wait expired. Nothing was sent.")
        : new Error(`The tool server did not answer within ${Math.round(limit / 1000)} seconds`);
      reject(error);
      waiting.abort(error);
    }, limit);
  });
  try {
    return await Promise.race([ask(waiting.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}
const HEALTH_FAILURE_THRESHOLD = 3;
const HEALTH_FAILURE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const BACKOFF_DURATION_MS = 10 * 60 * 1000; // 10 minutes

/**
 * The 2026 MCP protocol is opt-in in the v2 SDK. Streamable HTTP and stdio
 * connections negotiate automatically; deprecated HTTP+SSE stays on the
 * byte-compatible legacy handshake.
 */
export function clientOptionsForTransport(
  transport: MCPConnectionConfig["transport"]
): ClientOptions {
  return {
    capabilities: {},
    ...(transport !== "sse"
      ? { versionNegotiation: { mode: "auto" as const } }
      : {}),
  };
}

function isAuthenticationError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    /\b401\b/.test(normalized) ||
    normalized.includes("unauthorized") ||
    normalized.includes("authentication") ||
    normalized.includes("invalid token")
  );
}

function toolErrorMessage(result: CallToolResult): string {
  const text = result.content
    .filter((item): item is Extract<(typeof result.content)[number], { type: "text" }> =>
      item.type === "text"
    )
    .map((item) => item.text)
    .filter(Boolean)
    .join("\n");
  return text || "MCP tool reported an error";
}

/**
 * Manages MCP client connections with pooling, caching, and health tracking.
 *
 * - Connection pool is per-org, max connections controlled by MCP_MAX_CONNECTIONS_PER_ORG env
 * - LRU eviction when pool is full
 * - Health tracking: 3 failures in 5 minutes triggers 10-minute backoff
 * - Idle connections cleaned up after 5 minutes of inactivity
 */
export class MCPClientManager {
  private pool = new Map<string, PoolEntry>();
  private managedRequests = new WeakMap<MCPConnectionConfig, PoolUse>();
  private openings = new Map<() => void, Pick<MCPConnectionConfig, "orgId" | "connectionId">>();
  private waiters = new Map<() => void, string>();
  private shutdowns = 0;
  private health = new Map<string, HealthEntry>();
  /** How often a connection was closed because its settings changed or it is gone. What began before says nothing about it now. */
  private closings = new Map<string, number>();
  private orgConnectionCount = new Map<string, Set<string>>();
  private toolCache = new ToolCache();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private answerLimits = ANSWER_LIMITS_MS;
  private stdioLimits = { request: STDIO_REQUEST_LIMIT_MS, answer: STDIO_ANSWER_LIMIT_MS };
  private onAuthError?: (connectionId: string, error: string) => void;

  setAuthErrorHandler(handler: (connectionId: string, error: string) => void) {
    this.onAuthError = handler;
  }

  constructor() {
    this.startIdleCleanup();
  }

  private get maxConnectionsPerOrg(): number {
    const envVal = process.env.MCP_MAX_CONNECTIONS_PER_ORG;
    return envVal ? parseInt(envVal, 10) : MAX_CONNECTIONS_DEFAULT;
  }

  // Each call gets a distinct key, even when two calls share the same config.
  private managedConfig(config: MCPConnectionConfig, use: PoolUse): MCPConnectionConfig {
    const request = { ...config };
    this.managedRequests.set(request, use);
    return request;
  }

  /**
   * Connect to an MCP server. Returns the pooled client if already connected.
   * Prefer the least recently used idle client, waiting if every slot is busy.
   */
  async connect(config: MCPConnectionConfig, to: keyof typeof ANSWER_LIMITS_MS = "use"): Promise<Client> {
    const generation = this.shutdowns;
    if (!this.idleTimer) this.startIdleCleanup();
    const use = this.managedRequests.get(config);
    if (use) this.managedRequests.delete(config);
    const { connectionId, orgId } = config;
    const begun = this.closingsOf(connectionId);
    const deadline = Date.now() + this.answerLimit(config, to).limit;
    let waited = false;
    for (;;) {
      if (this.shutdowns !== generation || use?.signal?.aborted) throw new PoolUnavailable("Connection cancelled before sending.");
      if (this.closingsOf(connectionId) !== begun) throw new PoolUnavailable("This connection was changed meanwhile. Try again.");
      if (waited && Date.now() >= deadline) throw new PoolUnavailable("All connections are busy. Nothing was sent.");

      const health = this.health.get(connectionId);
      if (health && Date.now() < health.backoffUntil) {
        throw new Error(
          `Connection ${connectionId} is in backoff until ${new Date(health.backoffUntil).toISOString()}`
        );
      }
      if (health?.backoffUntil) this.health.delete(connectionId);

      const existing = this.pool.get(connectionId);
      if (existing) return this.take(existing, use);
      if (this.makeRoom(orgId)) break;
      waited = true;
      if (use) use.deadline = deadline;
      await this.waitForRoom(orgId, deadline, use?.signal);
    }

    // Reserve before yielding so two woken operations cannot take the same place.
    // Standalone connect() calls retain their parallel handshake behavior.
    const release = () => {
      use?.signal?.removeEventListener("abort", release);
      if (this.openings.delete(release)) this.wakeWaiters(orgId);
    };
    if (use) {
      this.openings.set(release, { orgId, connectionId });
      use.signal?.addEventListener("abort", release, { once: true });
    }
    try {
      const remaining = waited ? deadline - Date.now() : undefined;
      if (remaining !== undefined && remaining <= 0) throw new PoolUnavailable("All connections are busy. Nothing was sent.");
      const client = await this.connectFreshClient(config, `deft-mcp-${config.connectionSlug}`, to, remaining);
      if (this.shutdowns !== generation || this.closingsOf(connectionId) !== begun) {
        void client.close().catch(() => {});
        throw new PoolUnavailable("This connection was changed meanwhile. Try again.");
      }

      if (use?.signal?.aborted) {
        void client.close().catch(() => {});
        throw new PoolUnavailable("Connection cancelled before sending.");
      }

      const sooner = this.pool.get(connectionId);
      if (sooner) {
        void client.close().catch(() => {});
        return this.take(sooner, use);
      }

      const entry = { client, config, lastUsed: Date.now(), users: 0 };
      this.pool.set(connectionId, entry);
      this.trackOrgConnection(orgId, connectionId);
      return this.take(entry, use);
    } catch (error) {
      if (this.shutdowns !== generation) throw new PoolUnavailable("Connection cancelled before sending.");
      if (use?.signal?.aborted && !(error instanceof Error && isAuthenticationError(error.message))) {
        throw new PoolUnavailable("Connection cancelled before sending.");
      }
      throw error;
    } finally {
      release();
    }
  }

  /**
   * Disconnect a connection whose settings changed or that is gone, and remove it from the pool.
   */
  async disconnect(connectionId: string): Promise<void> {
    this.closings.set(connectionId, this.closingsOf(connectionId) + 1);
    for (const [release, pending] of this.openings) {
      if (pending.connectionId === connectionId) release();
    }
    await this.closeKept(connectionId, true);
  }

  /** Gives up the kept connection, then closes it. With the same settings it can be made again at any time. */
  private async closeKept(connectionId: string, clearHealth: boolean): Promise<void> {
    const entry = this.pool.get(connectionId);
    this.toolCache.invalidate(connectionId);
    if (clearHealth) this.health.delete(connectionId);
    this.wakeWaiters(entry?.config.orgId);
    if (!entry) return;

    this.pool.delete(connectionId);
    this.removeOrgConnection(entry.config.orgId, connectionId);
    try {
      await entry.client.close();
    } catch {
      // Ignore close errors
    }
  }

  private closingsOf(connectionId: string): number {
    return this.closings.get(connectionId) ?? 0;
  }

  /**
   * Whether a failure says nothing about the connection as it is now: another client than the one that failed is kept,
   * or its settings changed since the attempt began.
   */
  private isReplaced(connectionId: string, failed: Client | undefined, begun: number): boolean {
    const kept = this.pool.get(connectionId);
    return this.closingsOf(connectionId) !== begun || (kept !== undefined && kept.client !== failed);
  }

  /** Counts a failure and closes the connection that failed. */
  private async noteFailure(connectionId: string, failed: Client | undefined, begun: number): Promise<void> {
    if (this.isReplaced(connectionId, failed, begun)) return;
    this.recordFailure(connectionId);
    await this.closeKept(connectionId, false);
  }

  /**
   * Test a connection by connecting, listing tools, and disconnecting.
   * Returns the list of discovered tools on success.
   */
  async testConnection(config: MCPConnectionConfig): Promise<MCPTool[]> {
    return (await this.testToolDiscovery(config)).tools;
  }

  /** Test a connection once and retain a policy-free provider projection from
   * the same listTools response. */
  async testToolDiscovery(config: MCPConnectionConfig): Promise<MCPToolDiscovery> {
    const generation = this.shutdowns;
    const client = await this.connectFreshClient(
      config,
      `deft-mcp-test-${config.connectionSlug}`,
      "use"
    );

    try {
      if (this.shutdowns !== generation) throw new PoolUnavailable("Connection cancelled before sending.");
      const { limit, timeout } = this.answerLimit(config, "use");
      const result = await answerWithin(limit, (signal) => client.listTools({}, { timeout, signal }));
      if (this.shutdowns !== generation) throw new PoolUnavailable("Discovery cancelled during shutdown.");
      return {
        tools: result.tools.map((tool) => this.mapTool(tool, config, [])),
        providerTools: result.tools.map((tool) => this.mapProviderTool(tool)),
      };
    } finally {
      try {
        await client.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  /**
   * Discover tools from an MCP server, applying overrides.
   * Always fetches fresh from the server and updates cache.
   */
  async discoverTools(
    config: MCPConnectionConfig,
    overrides: MCPToolOverride[] = []
  ): Promise<MCPTool[]> {
    return (await this.discoverToolDiscovery(config, overrides)).tools;
  }

  /** Discover once, returning both the exact legacy projection and a raw
   * provider projection captured before overrides/filtering/classification. */
  async discoverToolDiscovery(
    config: MCPConnectionConfig,
    overrides: MCPToolOverride[] = []
  ): Promise<MCPToolDiscovery> {
    const generation = this.shutdowns;
    let result;
    const use: PoolUse = {};
    let client: Client | undefined;
    const begun = this.closingsOf(config.connectionId);
    try {
      const connected = client = await this.connect(this.managedConfig(config, use), "look");
      this.checkUse(use);
      const { limit, timeout } = this.answerLimit(config, "look");
      result = await answerWithin(limit, (signal) => connected.listTools({}, { cacheMode: "refresh", timeout, signal }));
      if (this.shutdowns !== generation) throw new PoolUnavailable("Discovery cancelled during shutdown.");
      this.clearFailures(config.connectionId);
    } catch (error) {
      if (error instanceof PoolUnavailable || this.shutdowns !== generation) throw error;
      await this.noteFailure(config.connectionId, client, begun);
      throw error;
    } finally {
      this.release(use);
    }

    const providerTools = result.tools.map((tool) => this.mapProviderTool(tool));
    const tools = result.tools
      .map((tool) => this.mapTool(tool, config, overrides))
      .filter((tool) => {
        const override = overrides.find((o) => o.toolName === tool.originalName);
        return !override?.disabled;
      });

    const discovery = { tools, providerTools };
    if (this.closingsOf(config.connectionId) === begun) this.toolCache.setDiscovery(config.connectionId, discovery);
    return discovery;
  }

  /**
   * Get cached tools if available and fresh, otherwise re-discover.
   */
  async getCachedTools(
    config: MCPConnectionConfig,
    overrides: MCPToolOverride[] = []
  ): Promise<MCPTool[]> {
    const cached = this.toolCache.get(config.connectionId);
    if (cached) return cached;

    return this.discoverTools(config, overrides);
  }

  /** Get the paired legacy/provider projections from cache, or produce both
   * from one fresh provider request. */
  async getCachedToolDiscovery(
    config: MCPConnectionConfig,
    overrides: MCPToolOverride[] = []
  ): Promise<MCPToolDiscovery> {
    const cached = this.toolCache.getDiscovery(config.connectionId);
    if (cached) return cached;
    return this.discoverToolDiscovery(config, overrides);
  }

  /**
   * Execute a tool on an MCP server once. The v2 SDK owns the cancellable
   * request timeout, so there is no orphaned Promise.race timer and no blind
   * replay of potentially non-idempotent writes.
   */
  async executeTool(
    config: MCPConnectionConfig,
    toolName: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<MCPResult> {
    const generation = this.shutdowns;
    const use: PoolUse = { signal };
    const startTime = Date.now();
    let client: Client | undefined;
    const begun = this.closingsOf(config.connectionId);

    try {
      client = await this.connect(this.managedConfig(config, use), "use");
      this.checkUse(use);

      const result = await client.callTool(
        { name: toolName, arguments: params },
        { timeout: EXECUTE_TIMEOUT_MS, signal }
      );

      // The connection itself worked even when the tool returned isError.
      if (this.shutdowns === generation && this.closingsOf(config.connectionId) === begun) {
        this.clearFailures(config.connectionId);
      }

      return {
        success: result.isError !== true,
        content: result.content,
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent }
          : {}),
        ...(result._meta ? { meta: result._meta } : {}),
        rawResult: result as unknown as Record<string, unknown>,
        ...(result.isError === true ? { error: toolErrorMessage(result) } : {}),
        durationMs: Date.now() - startTime,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";

      if (error instanceof PoolUnavailable) {
        return { success: false, content: null, error: message, durationMs: Date.now() - startTime };
      }
      if (this.shutdowns !== generation || (signal?.aborted && !isAuthenticationError(message))) {
        return { success: false, content: null, error: "The tool outcome is unknown.", durationMs: Date.now() - startTime };
      }
      // Authentication failures are never retried and immediately enter backoff.
      if (isAuthenticationError(message) && !this.isReplaced(config.connectionId, client, begun)) {
        this.health.set(config.connectionId, {
          failureCount: 0,
          firstFailureAt: 0,
          backoffUntil: Date.now() + BACKOFF_DURATION_MS,
        });
        await this.closeKept(config.connectionId, false);
        if (this.shutdowns === generation) {
          this.onAuthError?.(config.connectionId, "Auth token expired — reconnect required");
        }
        return {
          success: false,
          content: null,
          error:
            "MCP connection auth expired. Please reconnect in Settings > Integrations.",
          durationMs: Date.now() - startTime,
        };
      }

      await this.noteFailure(config.connectionId, client, begun);
      return {
        success: false,
        content: null,
        error: message,
        durationMs: Date.now() - startTime,
      };
    } finally {
      this.release(use);
    }
  }

  /**
   * Shut down the manager: disconnect all connections, stop idle cleanup.
   */
  async shutdown(): Promise<void> {
    // Cancel earlier work, but allow the same manager to start again.
    this.shutdowns++;
    for (const release of this.openings.keys()) release();
    this.wakeWaiters();
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }

    const disconnects = Array.from(this.pool.keys()).map((id) =>
      this.disconnect(id)
    );
    // A new connection may already be in use by the time the old clients close.
    this.toolCache.clear();
    this.orgConnectionCount.clear();
    this.health.clear();
    await Promise.allSettled(disconnects);
  }

  // --- Private helpers ---

  /**
   * Connect a new client. Streamable HTTP and stdio opt into 2026 version
   * negotiation; legacy SSE remains available only when explicitly selected.
   * An outage or malformed HTTP response is not evidence of SSE support.
   */
  private async connectFreshClient(
    config: MCPConnectionConfig,
    clientName: string,
    to: keyof typeof ANSWER_LIMITS_MS,
    remaining?: number
  ): Promise<Client> {
    const client = new Client(
      { name: clientName, version: "0.0.1" },
      clientOptionsForTransport(config.transport)
    );
    const transport = createTransport(config);
    // One limit for the whole handshake: the SDK counts each of its requests
    // on its own, and does not limit the opening of an SSE stream.
    const { limit, timeout } = this.answerLimit(config, to);
    let connecting: Promise<void> | undefined;
    try {
      await answerWithin(remaining ?? limit, () => connecting = client.connect(transport, { timeout }), remaining !== undefined);
      return client;
    } catch (error) {
      // Until the SDK has settled how to greet the server, the client does not
      // hold the transport yet, and closing the client closes nothing.
      const close = () => Promise.allSettled([client.close(), transport.close()]);
      connecting?.then(close, () => undefined);
      await close();
      throw error;
    }
  }

  /** `limit`: for the whole answer. `timeout`: for each request in it. */
  private answerLimit(config: MCPConnectionConfig, to: keyof typeof ANSWER_LIMITS_MS): { limit: number; timeout: number } {
    return config.transport === "stdio"
      ? { limit: this.stdioLimits.answer, timeout: this.stdioLimits.request }
      : { limit: this.answerLimits[to], timeout: this.answerLimits[to] };
  }

  private mapTool(
    tool: Tool,
    config: MCPConnectionConfig,
    overrides: MCPToolOverride[]
  ): MCPTool {
    const override = overrides.find((o) => o.toolName === tool.name);
    const annotations = (tool as { annotations?: Record<string, unknown> }).annotations ?? null;

    const classified = classifyTool(tool.name, annotations);

    return {
      name: `mcp__${config.connectionSlug}__${tool.name}`,
      originalName: tool.name,
      description: override?.description ?? tool.description ?? "",
      inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {},
      ...(tool.outputSchema
        ? { outputSchema: tool.outputSchema as Record<string, unknown> }
        : {}),
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.icons ? { icons: tool.icons } : {}),
      ...(tool.execution
        ? { execution: tool.execution as Record<string, unknown> }
        : {}),
      connectionId: config.connectionId,
      connectionSlug: config.connectionSlug,
      isWrite: override?.isWrite ?? classified.isWrite,
      approvalTier: override?.approvalTier ?? classified.approvalTier,
      annotations,
      rawTool: tool as unknown as Record<string, unknown>,
    };
  }

  private mapProviderTool(tool: Tool): MCPProviderTool {
    return {
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {},
      ...(tool.outputSchema
        ? { outputSchema: tool.outputSchema as Record<string, unknown> }
        : {}),
      ...(tool.title ? { title: tool.title } : {}),
    };
  }

  private trackOrgConnection(orgId: string, connectionId: string): void {
    let connections = this.orgConnectionCount.get(orgId);
    if (!connections) {
      connections = new Set();
      this.orgConnectionCount.set(orgId, connections);
    }
    connections.add(connectionId);
  }

  private removeOrgConnection(orgId: string, connectionId: string): void {
    const connections = this.orgConnectionCount.get(orgId);
    if (connections) {
      connections.delete(connectionId);
      if (connections.size === 0) {
        this.orgConnectionCount.delete(orgId);
      }
    }
  }

  private take(entry: PoolEntry, use?: PoolUse): Client {
    entry.lastUsed = Date.now();
    if (use) {
      entry.users++;
      use.entry = entry;
    }
    return entry.client;
  }

  private checkUse({ entry, signal, deadline }: PoolUse): void {
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new PoolUnavailable("The connection wait expired. Nothing was sent.");
    }
    if (signal?.aborted || (entry && this.pool.get(entry.config.connectionId) !== entry)) {
      throw new PoolUnavailable("Connection cancelled before sending.");
    }
  }

  private release({ entry }: PoolUse): void {
    if (entry && --entry.users === 0) this.wakeWaiters(entry.config.orgId);
  }

  private wakeWaiters(orgId?: string): void {
    for (const [wake, org] of this.waiters) {
      if (orgId === undefined || org === orgId) wake();
    }
  }

  private waitForRoom(orgId: string, deadline: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, deadline - Date.now());
      this.waiters.set(wake, orgId);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }

  private makeRoom(orgId: string): boolean {
    const connections = this.orgConnectionCount.get(orgId);
    let count = connections?.size ?? 0;
    for (const opening of this.openings.values()) {
      if (opening.orgId === orgId) count++;
    }
    if (count < this.maxConnectionsPerOrg) return true;

    let oldest: PoolEntry | undefined;
    for (const id of connections ?? []) {
      const entry = this.pool.get(id);
      if (entry && !entry.users && (!oldest || entry.lastUsed < oldest.lastUsed)) oldest = entry;
    }
    if (!oldest) return false;
    const id = oldest.config.connectionId;
    void this.closeKept(id, true);
    return true;
  }

  private recordFailure(connectionId: string): void {
    const now = Date.now();
    const entry = this.health.get(connectionId) ?? {
      failureCount: 0,
      firstFailureAt: 0,
      backoffUntil: 0,
    };

    // Reset failure window if first failure is too old
    if (
      entry.firstFailureAt > 0 &&
      now - entry.firstFailureAt > HEALTH_FAILURE_WINDOW_MS
    ) {
      entry.failureCount = 0;
      entry.firstFailureAt = 0;
    }

    if (entry.failureCount === 0) {
      entry.firstFailureAt = now;
    }

    entry.failureCount++;

    if (entry.failureCount >= HEALTH_FAILURE_THRESHOLD) {
      entry.backoffUntil = now + BACKOFF_DURATION_MS;
      entry.failureCount = 0;
      entry.firstFailureAt = 0;
    }
    this.health.set(connectionId, entry);
  }

  private clearFailures(connectionId: string): void {
    this.health.delete(connectionId);
  }

  private startIdleCleanup(): void {
    this.idleTimer = setInterval(() => {
      const now = Date.now();
      for (const [connectionId, entry] of this.pool) {
        if (!entry.users && now - entry.lastUsed > IDLE_TIMEOUT_MS) {
          this.closeKept(connectionId, true).catch(() => {
            // Ignore cleanup errors
          });
        }
      }
    }, IDLE_CHECK_INTERVAL_MS);

    // Allow the process to exit even if timer is running
    if (this.idleTimer && typeof this.idleTimer.unref === "function") {
      this.idleTimer.unref();
    }
  }
}

/** Singleton MCP client manager instance */
export const mcpClientManager = new MCPClientManager();
