import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { appActionBindings, mcpConnections, mcpToolOverrides } from '@deft/db/schema';
import { mcpClientManager, type MCPToolOverride } from '@deft/mcp';
import { capabilityService } from '../lib/capability-service.js';
import { canonicalMcpToolName, mergeMcpToolOverrides } from '../lib/mcp-tools.js';
import { isMcpToolEnabled, storedMcpToolName } from '../lib/mcp-tool-identity.js';
import {
  mcpAuthTypeSchema,
  mcpCredentialInputSchema,
  redactMcpConnection,
  storeMcpCredential,
} from '../lib/mcp-connection-auth.js';
import { validateMcpConnectionTarget } from '../lib/mcp-connection-validation.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';

export const mcpConnectionRoutes = new Hono();

// Connector configuration can create outbound network clients and, in
// self-hosted mode, spawn explicitly configured stdio commands. Treat the
// whole surface as an administrative control plane rather than ordinary
// workspace data.
mcpConnectionRoutes.use('*', async (c, next) => {
  const role = c.get('user').role;
  if (role !== 'owner' && role !== 'admin') {
    return c.json({ error: 'Only owners or admins can manage MCP connections', code: 'FORBIDDEN' }, 403);
  }
  return next();
});

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function connectionSlug(name: string): string {
  const base = slugify(name);
  if (base) return base;
  // Names with no ASCII letters or digits still need a stable [a-z0-9-]+ slug
  // so tool names stay parseable and distinct names do not share one fallback.
  return `tools-${createHash('sha256').update(name.trim().normalize('NFC')).digest('hex').slice(0, 12)}`;
}

const nonBlankNameSchema = z.string().min(1).refine((value) => value.trim().length > 0);

type McpToolOverrideRow = typeof mcpToolOverrides.$inferSelect;
type DbTrustTier = McpToolOverrideRow['trust_tier_override'];

function dbTierToMcpTier(tier: DbTrustTier): MCPToolOverride['approvalTier'] {
  if (tier === 'auto') return 'auto-execute';
  if (tier === 'quick') return 'quick-approve';
  if (tier === 'full') return 'full-review';
  return undefined;
}

function mcpTierToDbTier(tier: MCPToolOverride['approvalTier']): DbTrustTier {
  if (tier === 'auto-execute') return 'auto';
  if (tier === 'quick-approve') return 'quick';
  if (tier === 'full-review') return 'full';
  return null;
}

function mergeOverrideRows(toolName: string, rows: readonly McpToolOverrideRow[]): MCPToolOverride {
  let merged: MCPToolOverride | undefined;
  for (const row of rows) {
    merged = mergeMcpToolOverrides(merged, {
      toolName,
      approvalTier: dbTierToMcpTier(row.trust_tier_override),
      disabled: row.is_disabled,
    });
  }
  return merged ?? { toolName, disabled: false };
}

function collapseOverrideRows(rows: readonly McpToolOverrideRow[]): McpToolOverrideRow[] {
  const grouped = new Map<string, McpToolOverrideRow[]>();
  for (const row of rows) {
    const toolName = canonicalMcpToolName(row.tool_name);
    const group = grouped.get(toolName);
    if (group) group.push(row);
    else grouped.set(toolName, [row]);
  }
  return Array.from(grouped.entries(), ([toolName, group]) => {
    const merged = mergeOverrideRows(toolName, group);
    const primary = group.find((row) => row.tool_name === toolName) ?? group[0]!;
    return {
      ...primary,
      tool_name: toolName,
      trust_tier_override: mcpTierToDbTier(merged.approvalTier),
      is_disabled: Boolean(merged.disabled),
    };
  });
}

const ambiguousName = {
  error: 'Refresh the list of tools and choose again.',
  code: 'AMBIGUOUS_TOOL_NAME',
};

const toolListFields = {
  enabled_tools: z.array(z.string()).nullable().optional(),
  enabled_tools_are_original: z.boolean().optional(),
};

// A list has no cache to disambiguate names against when a connection is first
// created. Apply the same rule on edit, before writing any connection fields.
function toolListForSave(slug: string, names: string[] | null | undefined, originals: boolean | undefined) {
  if (names == null) return names;
  if (originals) return names.map((name) => storedMcpToolName(slug, name));
  return names.some((name) => canonicalMcpToolName(name) !== name) ? 'ambiguous' : names;
}

const createSchema = z.object({
  name: nonBlankNameSchema,
  transport: z.enum(['stdio', 'sse', 'streamable-http']).default('streamable-http'),
  server_url: z.string().nullable().optional(),
  stdio_command: z.string().nullable().optional(),
  stdio_args: z.array(z.string()).nullable().optional(),
  auth_type: mcpAuthTypeSchema.default('none'),
  credential: mcpCredentialInputSchema.optional(),
  default_trust_tier: z.enum(['auto', 'quick', 'full']).optional(),
  ...toolListFields,
}).strict();

const updateSchema = z.object({
  name: nonBlankNameSchema.optional(),
  transport: z.enum(['stdio', 'sse', 'streamable-http']).optional(),
  server_url: z.string().nullable().optional(),
  stdio_command: z.string().nullable().optional(),
  stdio_args: z.array(z.string()).nullable().optional(),
  auth_type: mcpAuthTypeSchema.optional(),
  credential: mcpCredentialInputSchema.optional(),
  is_active: z.boolean().optional(),
  default_trust_tier: z.enum(['auto', 'quick', 'full']).optional(),
  ...toolListFields,
}).strict();

const toolOverrideSchema = z.object({
  trust_tier_override: z.enum(['auto', 'quick', 'full']).nullable().optional(),
  is_disabled: z.boolean().optional(),
  // The name in the address is the tool's own name, not `mcp__<connection>__<tool>`.
  name_is_original: z.boolean().optional(),
});

// GET / — List org's MCP connections
mcpConnectionRoutes.get('/', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const connections = await db
    .select()
    .from(mcpConnections)
    .where(eq(mcpConnections.org_id, user.org_id));

  return c.json(connections.map((connection) => redactMcpConnection(connection)));
});

// GET /:id — Get single connection with tool overrides
mcpConnectionRoutes.get('/:id', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const id = c.req.param('id');

  const [connection] = await db
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)))
    .limit(1);

  if (!connection) {
    return c.json({ error: 'Connection not found', code: 'NOT_FOUND' }, 404);
  }

  const overrides = await db
    .select()
    .from(mcpToolOverrides)
    .where(and(
      eq(mcpToolOverrides.mcp_connection_id, id),
      eq(mcpToolOverrides.org_id, user.org_id),
    ));

  return c.json({
    ...redactMcpConnection(connection),
    tool_overrides: collapseOverrideRows(overrides),
  });
});

// POST / — Create connection
mcpConnectionRoutes.post('/', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const body = await c.req.json();
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  const data = parsed.data;
  const slug = connectionSlug(data.name);
  const enabled = toolListForSave(slug, data.enabled_tools, data.enabled_tools_are_original);
  if (enabled === 'ambiguous') return c.json(ambiguousName, 409);

  if (data.auth_type === 'api_key' && !data.credential) {
    return c.json({ error: 'API key authentication requires a credential', code: 'VALIDATION_ERROR' }, 400);
  }
  if (data.auth_type === 'none' && data.credential) {
    return c.json({ error: 'A credential cannot be supplied when authentication is disabled', code: 'VALIDATION_ERROR' }, 400);
  }
  const targetError = validateMcpConnectionTarget({
    transport: data.transport,
    serverUrl: data.server_url,
    stdioCommand: data.stdio_command,
    stdioArgs: data.stdio_args,
  });
  if (targetError) {
    return c.json({ error: targetError, code: 'VALIDATION_ERROR' }, 400);
  }

  // Check for duplicate slug in org
  const [existing] = await db
    .select({ id: mcpConnections.id })
    .from(mcpConnections)
    .where(and(eq(mcpConnections.org_id, user.org_id), eq(mcpConnections.slug, slug)))
    .limit(1);

  if (existing) {
    return c.json({ error: 'A connection with this name already exists', code: 'DUPLICATE_SLUG' }, 409);
  }

  let connection: typeof mcpConnections.$inferSelect | undefined;
  try {
    [connection] = await db
      .insert(mcpConnections)
      .values({
        org_id: user.org_id,
        name: data.name,
        slug,
        transport: data.transport,
        server_url: data.server_url ?? null,
        stdio_command: data.stdio_command ?? null,
        stdio_args: data.stdio_args ?? null,
        auth_type: data.auth_type,
        auth_config_encrypted: data.credential ? storeMcpCredential(data.credential) : null,
        default_trust_tier: data.default_trust_tier ?? 'full',
        enabled_tools: enabled ?? null,
        created_by: user.id,
      })
      .returning();
  } catch (error: any) {
    const cause = error?.cause ?? error;
    if (cause?.code === '23505' && cause?.constraint === 'mcp_conn_slug_unique') {
      return c.json({ error: 'A connection with this name already exists', code: 'DUPLICATE_SLUG' }, 409);
    }
    throw error;
  }

  if (!connection) {
    return c.json({ error: 'Failed to create connection', code: 'CREATE_FAILED' }, 500);
  }
  return c.json(redactMcpConnection(connection), 201);
});

// PUT /:id — Update connection
mcpConnectionRoutes.put('/:id', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await c.req.json();
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  const [existing] = await db
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)))
    .limit(1);

  if (!existing) {
    return c.json({ error: 'Connection not found', code: 'NOT_FOUND' }, 404);
  }

  const data = parsed.data;
  if (data.enabled_tools_are_original !== undefined && data.enabled_tools === undefined) {
    return c.json({ error: 'Provide the list of tools.', code: 'VALIDATION_ERROR' }, 400);
  }
  const enabled = toolListForSave(existing.slug, data.enabled_tools, data.enabled_tools_are_original);
  if (enabled === 'ambiguous') return c.json(ambiguousName, 409);
  const nextAuthType = data.auth_type ?? existing.auth_type;

  if (data.credential && nextAuthType !== 'api_key') {
    return c.json({ error: 'A credential requires API key authentication', code: 'VALIDATION_ERROR' }, 400);
  }
  if (
    nextAuthType === 'api_key'
    && !data.credential
    && (existing.auth_config_encrypted === null || existing.auth_config_encrypted === undefined)
  ) {
    return c.json({ error: 'API key authentication requires a credential', code: 'VALIDATION_ERROR' }, 400);
  }
  const targetError = validateMcpConnectionTarget({
    transport: data.transport ?? existing.transport,
    serverUrl: data.server_url !== undefined ? data.server_url : existing.server_url,
    stdioCommand: data.stdio_command !== undefined ? data.stdio_command : existing.stdio_command,
    stdioArgs: data.stdio_args !== undefined
      ? data.stdio_args
      : (existing.stdio_args as string[] | null),
  });
  if (targetError) {
    return c.json({ error: targetError, code: 'VALIDATION_ERROR' }, 400);
  }

  const updateData: Record<string, unknown> = {};

  if (data.name !== undefined) {
    updateData.name = data.name;
  }
  if (data.transport !== undefined) updateData.transport = data.transport;
  if (data.server_url !== undefined) updateData.server_url = data.server_url;
  if (data.stdio_command !== undefined) updateData.stdio_command = data.stdio_command;
  if (data.stdio_args !== undefined) updateData.stdio_args = data.stdio_args;
  if (data.auth_type !== undefined) updateData.auth_type = data.auth_type;
  if (data.auth_type === 'none') updateData.auth_config_encrypted = null;
  if (data.credential !== undefined) {
    updateData.auth_config_encrypted = storeMcpCredential(data.credential);
    // Unsupported legacy OAuth rows are disabled by the startup migration.
    // Supplying a supported credential is the explicit recovery action.
    updateData.is_active = true;
    updateData.connection_error = null;
  }
  if (data.is_active !== undefined) updateData.is_active = data.is_active;
  if (data.default_trust_tier !== undefined) updateData.default_trust_tier = data.default_trust_tier;
  if (enabled !== undefined) updateData.enabled_tools = enabled;

  const [updated] = await db
    .update(mcpConnections)
    .set(updateData)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)))
    .returning();

  if (!updated) {
    return c.json({ error: 'Failed to update connection', code: 'UPDATE_FAILED' }, 500);
  }

  // Ensure future requests do not reuse a client holding stale URL/auth data.
  await mcpClientManager.disconnect(id);

  return c.json(redactMcpConnection(updated));
});

// DELETE /:id — Delete connection
mcpConnectionRoutes.delete('/:id', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const id = c.req.param('id');

  const [existing] = await db
    .select({ id: mcpConnections.id })
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)))
    .limit(1);

  if (!existing) {
    return c.json({ error: 'Connection not found', code: 'NOT_FOUND' }, 404);
  }

  // Historical App bindings pin the exact connector used during grant review.
  // Refuse hard deletion before disconnecting the live client; a later
  // lifecycle can revoke/tombstone the grant without destroying audit lineage.
  const [appBinding] = await db
    .select({ id: appActionBindings.id })
    .from(appActionBindings)
    .where(and(
      eq(appActionBindings.org_id, user.org_id),
      eq(appActionBindings.mcp_connection_id, id),
    ))
    .limit(1);
  if (appBinding) {
    return c.json({
      error: 'Connection is retained by an App grant and cannot be deleted',
      code: 'CONNECTION_IN_USE',
    }, 409);
  }

  // Delete before disconnecting so a concurrent App binding cannot leave a
  // still-persisted connection with its live client unexpectedly torn down.
  try {
    await db
      .delete(mcpConnections)
      .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)));
  } catch (error: any) {
    const cause = error?.cause ?? error;
    if (cause?.code === '23503' && cause?.constraint === 'app_action_bindings_mcp_connection_fk') {
      return c.json({
        error: 'Connection is retained by an App grant and cannot be deleted',
        code: 'CONNECTION_IN_USE',
      }, 409);
    }
    throw error;
  }

  try {
    await mcpClientManager.disconnect(id);
  } catch {
    // Ignore disconnect errors — connection may not be active.
  }

  return c.json({ success: true });
});

// POST /:id/test — Test connection
mcpConnectionRoutes.post('/:id/test', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const id = c.req.param('id');

  const [connection] = await db
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)))
    .limit(1);

  if (!connection) {
    return c.json({ error: 'Connection not found', code: 'NOT_FOUND' }, 404);
  }

  try {
    const { tools } = await capabilityService.discover({
      provider_kind: 'mcp',
      mode: 'test',
      org_id: user.org_id,
      provider_instance_id: connection.id,
    });

    await db
      .update(mcpConnections)
      .set({
        last_connected_at: new Date(),
        connection_error: null,
        tools_cache: tools as any,
        tools_cached_at: new Date(),
      })
      .where(eq(mcpConnections.id, id));

    return c.json({ success: true, tools_count: tools.length, tools });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';

    await db
      .update(mcpConnections)
      .set({ connection_error: errorMessage })
      .where(eq(mcpConnections.id, id));

    return c.json({ success: false, error: errorMessage }, 502);
  }
});

// POST /:id/refresh-tools — Re-discover tools
mcpConnectionRoutes.post('/:id/refresh-tools', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const id = c.req.param('id');

  const [connection] = await db
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)))
    .limit(1);

  if (!connection) {
    return c.json({ error: 'Connection not found', code: 'NOT_FOUND' }, 404);
  }

  const overrideRows = await db
    .select()
    .from(mcpToolOverrides)
    .where(and(
      eq(mcpToolOverrides.mcp_connection_id, id),
      eq(mcpToolOverrides.org_id, user.org_id),
    ));
  // The list is kept with every tool of the server, so that a switched-off one
  // stays on the page and can be switched on again. Agents are offered, and can
  // run, only what mcp_tool_overrides allows at that moment. The approval
  // settings go along: the list is also the one agents' tools are read from.
  const overrides = collapseOverrideRows(overrideRows).map((row) => ({
    toolName: row.tool_name,
    approvalTier: dbTierToMcpTier(row.trust_tier_override),
    disabled: false,
  }));

  try {
    const { tools } = await capabilityService.discover({
      provider_kind: 'mcp',
      mode: 'refresh',
      org_id: user.org_id,
      provider_instance_id: connection.id,
      overrides,
    });

    await db
      .update(mcpConnections)
      .set({
        tools_cache: tools as any,
        tools_cached_at: new Date(),
        last_connected_at: new Date(),
        connection_error: null,
      })
      .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)));

    return c.json({ success: true, tools_count: tools.length, tools });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';

    await db
      .update(mcpConnections)
      .set({ connection_error: errorMessage })
      .where(and(eq(mcpConnections.id, id), eq(mcpConnections.org_id, user.org_id)));

    return c.json({ success: false, error: errorMessage }, 502);
  }
});

function cachedToolOriginalName(entry: unknown, connectionSlug: string): string | null {
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as { originalName?: unknown; name?: unknown };
  if (typeof record.originalName === 'string' && record.originalName.trim().length > 0) {
    return record.originalName;
  }
  if (typeof record.name === 'string' && record.name.trim().length > 0) {
    if (!record.name.startsWith('mcp__')) return record.name;
    const ownPrefix = `mcp__${connectionSlug}__`;
    if (record.name.startsWith(ownPrefix) && record.name.slice(ownPrefix.length).trim().length > 0) {
      return record.name.slice(ownPrefix.length);
    }
  }
  return null;
}

/** Whether the connection's cached tool list offers a tool under this exact original name. */
function offersToolNamed(toolsCache: unknown, connectionSlug: string, name: string): boolean {
  return Array.isArray(toolsCache)
    && toolsCache.some((entry) => cachedToolOriginalName(entry, connectionSlug) === name);
}

// PUT /:id/tools/:toolName — Create or update tool override
mcpConnectionRoutes.put('/:id/tools/:toolName', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const connectionId = c.req.param('id');
  const requestedToolName = c.req.param('toolName');
  const body = await c.req.json();
  const parsed = toolOverrideSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  const data = parsed.data;
  const hasTrustTier = data.trust_tier_override !== undefined;
  const hasIsDisabled = data.is_disabled !== undefined;
  if (!hasTrustTier && !hasIsDisabled) {
    return c.json({ error: 'At least one tool setting must be provided', code: 'VALIDATION_ERROR' }, 400);
  }

  // Without the mark a prefixed name is a full name, as it always was.
  const toolName = data.name_is_original ? requestedToolName : canonicalMcpToolName(requestedToolName);
  if (!toolName.trim() || (!data.name_is_original && requestedToolName.startsWith('mcp__') && toolName === requestedToolName)) {
    return c.json({ error: 'Invalid tool name', code: 'VALIDATION_ERROR' }, 400);
  }

  const result = await db.transaction(async (tx) => {
    // Lock the scoped connection row first (matching DELETE CASCADE and strong
    // enough for the AFTER trigger updating mcp_connections) so concurrent
    // override writes serialize cleanly, including first-time inserts.
    const [connection] = await tx
      .select({
        id: mcpConnections.id,
        slug: mcpConnections.slug,
        tools_cache: mcpConnections.tools_cache,
        enabled_tools: mcpConnections.enabled_tools,
      })
      .from(mcpConnections)
      .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.org_id, user.org_id)))
      .limit(1)
      .for('update');

    if (!connection) return null;

    // Read all rows so historical legacy-prefixed duplicates are merged with
    // the stricter policy before applying the sent field and collapsing to one,
    // and so unmarked prefixed writes cannot silently retarget another tool
    // when tools_cache is empty or stale.
    const overrideRows = await tx
      .select()
      .from(mcpToolOverrides)
      .where(and(
        eq(mcpToolOverrides.org_id, user.org_id),
        eq(mcpToolOverrides.mcp_connection_id, connectionId),
      ));

    // Without name_is_original, only resolve a prefixed name as a legacy full
    // name when tools_cache confirms the canonical tool and nothing identifies
    // the unstripped name itself as an original tool name.
    if (!data.name_is_original && toolName !== requestedToolName) {
      const requestedIsKnownOriginal =
        offersToolNamed(connection.tools_cache, connection.slug, requestedToolName)
        || overrideRows.some((row) => canonicalMcpToolName(row.tool_name) === requestedToolName)
        || (connection.enabled_tools ?? []).some((entry) => canonicalMcpToolName(entry) === requestedToolName);
      const canonicalConfirmedInCache = offersToolNamed(connection.tools_cache, connection.slug, toolName);
      // A stale cache may still list just the plain sibling. For an old
      // caller, keep disable-only writes and the already stored, fully
      // qualified form of a prefixed tool confirmed by the server.
      const disableOnly = data.is_disabled === true && !hasTrustTier;
      const knownWrappedTool = toolName.startsWith('mcp__')
        && storedMcpToolName(connection.slug, toolName) === requestedToolName
        && overrideRows.some((row) => row.tool_name === requestedToolName)
        && Array.isArray(connection.tools_cache)
        && connection.tools_cache.some((entry) => entry?.name === requestedToolName && entry?.originalName === toolName);
      if (requestedIsKnownOriginal || !canonicalConfirmedInCache || (!disableOnly && !knownWrappedTool)) {
        return { ambiguous: true as const };
      }
    }

    const storedToolName = storedMcpToolName(connection.slug, toolName);
    const shouldAllowInList =
      hasIsDisabled
      && data.is_disabled === false
      && connection.enabled_tools !== null
      && !isMcpToolEnabled(connection.enabled_tools, connection.slug, toolName);

    const matchingRows = overrideRows.filter((row) => canonicalMcpToolName(row.tool_name) === toolName);
    let outcome: { created: boolean; row: McpToolOverrideRow | undefined };

    if (matchingRows.length > 0) {
      const merged = mergeOverrideRows(toolName, matchingRows);
      const nextTrustTier = hasTrustTier
        ? (data.trust_tier_override ?? null)
        : mcpTierToDbTier(merged.approvalTier);
      const nextIsDisabled = hasIsDisabled
        ? data.is_disabled!
        : Boolean(merged.disabled);
      const primary = matchingRows.find((row) => row.tool_name === storedToolName) ?? matchingRows[0]!;
      const duplicateIds = matchingRows.filter((row) => row.id !== primary.id).map((row) => row.id);
      if (duplicateIds.length > 0) {
        await tx.delete(mcpToolOverrides).where(and(
          eq(mcpToolOverrides.org_id, user.org_id),
          eq(mcpToolOverrides.mcp_connection_id, connectionId),
          inArray(mcpToolOverrides.id, duplicateIds),
        ));
      }
      const [row] = await tx
        .update(mcpToolOverrides)
        .set({
          tool_name: storedToolName,
          trust_tier_override: nextTrustTier,
          is_disabled: nextIsDisabled,
        })
        .where(and(
          eq(mcpToolOverrides.id, primary.id),
          eq(mcpToolOverrides.org_id, user.org_id),
          eq(mcpToolOverrides.mcp_connection_id, connectionId),
        ))
        .returning();
      outcome = { created: false, row: row ? { ...row, tool_name: toolName } : row };
    } else {
      const [created] = await tx
        .insert(mcpToolOverrides)
        .values({
          org_id: user.org_id,
          mcp_connection_id: connectionId,
          tool_name: storedToolName,
          trust_tier_override: hasTrustTier ? (data.trust_tier_override ?? null) : null,
          is_disabled: hasIsDisabled ? data.is_disabled! : false,
        })
        .returning();
      outcome = { created: true, row: created ? { ...created, tool_name: toolName } : created };
    }

    if (shouldAllowInList && connection.enabled_tools !== null) {
      await tx
        .update(mcpConnections)
        .set({ enabled_tools: [...connection.enabled_tools, storedToolName] })
        .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.org_id, user.org_id)));
    }

    return outcome;
  });

  if (!result) {
    return c.json({ error: 'Connection not found', code: 'NOT_FOUND' }, 404);
  }
  if ('ambiguous' in result) {
    return c.json(ambiguousName, 409);
  }

  await mcpClientManager.disconnect(connectionId);
  return result.created ? c.json(result.row, 201) : c.json(result.row);
});
