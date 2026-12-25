# MCP & Agent Channel Compatibility Matrix

- **Release:** `v0.3.0-preview.171.5`
- **Date:** `2026-12-25`
- **Schema head:** `0.3.0-preview.171.4`
- **Surfaces covered:** Personal MCP (`/api/mcp/v1`) and Agent Channel v2 (`deft.agent_channel.v2`)

> **Qualification honesty notice:** Automated contract checks verify the Deft server endpoints, headers, discovery metadata, scope boundaries, and error handling only. Automated server verification never substitutes for live external HTTPS client qualification against a deployed workspace.
>
> **Personal connection boundary:** A Personal MCP token or OAuth grant acts strictly when you invoke Deft from your own AI client. It never creates an inbound `@mention` listener (such as `@chatgpt`, `@claude`, or a shared workspace employee) inside Deft.

## Product Model: Three Clean Primitives

Deft separates personal pull access, connected external agents, and built-in workspace AI into three explicit primitives:

1. **Personal MCP pull apps (`/api/mcp/v1`):** Your own AI apps (Claude Desktop, Claude Code, ChatGPT, Cursor / Grok Build, T3 Code, or custom Streamable HTTP clients) connect using your own AI plan and act strictly as you — zero workspace API keys required. Quick setup uses `?profile=full` for all granted tools. The shorter `?profile=core` and `?profile=work` lists remain available under **Details** on the same page.
2. **Connected Agent seats (`@deft/agent-bridge` + `deft.agent_channel.v2`):** External agents running on your own runtime (such as personal Claude Code and OpenAI CLI listeners, started with the one command their workspace shows, or custom team runtimes) connect via `@deft/agent-bridge` and employee MCP credentials so they genuinely reply in Deft channels and tasks as themselves. New connected agents default to **Private** sharing (and personal CLI runners enforce owner-only triggers locally) while staying governed by employee trust, sharing scope, and approval policies.
3. **Workspace AI (`@defty`):** Deft's built-in workspace assistant powered by optional workspace-configured LLM providers. Core workspace flows, personal MCP connections, and connected external agents all work without configuring workspace LLM keys.

## 1. Personal MCP Client Routes (`/api/mcp/v1`)

| # | Client Route | Transport / Auth Surface | Server Contract & Automated Tests | Live External HTTPS Client Qualification (Read / Write) |
| --- | --- | --- | --- | --- |
| 1 | **ChatGPT web** (Hosted plugin) | Streamable HTTP `POST /api/mcp/v1`, RFC 9728 OAuth discovery, `?profile=core\|work\|full` | `Verified (automated)` | `Pending live HTTPS test` |
| 2 | **ChatGPT desktop** (Direct MCP desktop host) | Streamable HTTP `POST /api/mcp/v1`, bearer / OAuth, `?profile=core\|work\|full` | `Verified (automated)` | `Pending live HTTPS test` |
| 3 | **Claude Desktop** (Remote custom connector) | Streamable HTTP `POST /api/mcp/v1`, RFC 9728 OAuth discovery, `?profile=core\|work\|full` | `Verified (automated)` | `Pending live HTTPS test` |
| 4 | **Cursor / Grok Build** (Agents Window) | Streamable HTTP `POST /api/mcp/v1`, user-level MCP config, `?profile=core\|work\|full` | `Verified (automated)` | `Pending live HTTPS test` |
| 5 | **Grok Build** (Terminal UI) | Streamable HTTP `POST /api/mcp/v1`, CLI credential store (separate from editor config), `?profile=core\|work\|full` | `Verified (automated)` | `Pending live HTTPS test` |
| 6 | **T3 Code** (Environment and provider — gateway on and off) | Streamable HTTP `POST /api/mcp/v1`, per-environment & per-provider Settings → Tools entry, `?profile=core\|work\|full` | `Verified (automated)` | `Pending live HTTPS test` |

### Server Contract Verified by Automated Tests

The following server behaviours are verified automatically for `/api/mcp/v1`, the one endpoint that all six clients use. No test runs the clients themselves:

- **Streamable HTTP POST & honest 405:** `POST /api/mcp/v1` handles JSON-RPC requests; `GET` and `DELETE` on `/api/mcp/v1` return `405 Method Not Allowed` with `Allow: POST` and error code `method_not_allowed` rather than fabricating session teardown responses.
- **RFC 9728 protected-resource metadata:** `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/api/mcp/v1`, and `/.well-known/oauth-protected-resource/api/mcp/hermes/v1` publish consistent authorization server metadata and `token_endpoint_auth_methods_supported: ["none"]`.
- **CORS header exposure:** `Access-Control-Expose-Headers` includes `WWW-Authenticate` and `Mcp-Session-Id` so desktop clients and pages on the workspace's own address can inspect OAuth challenges and session headers. Browser pages on other addresses are refused, except local development addresses on a self-hosted install.
- **Focused toolset profiles (`?profile=core|work|full`):** Narrows the advertised tool catalog to compact presets (`core` or `work`) or the full catalog (`full`), containing only registered human tools and never widening a token's granted scopes (a read-only grant never exposes write tools in any profile).
- **Approval review permissions.** Guests' AI apps have no approval tools. For members, admins and owners, `read:workspace` lets a client list and read pending approvals. Decisions require `approve:actions` or `write:workspace`. Approving an App Run requires both `invoke:apps` and `write:workspace`.
- **Bearer & `401` rate-limiting:** Unauthenticated or invalid bearer probes are rate-limited cleanly with standard retry guidance.
- **Credential-free diagnostics:** Diagnostic endpoints and error responses never echo bearer tokens, secrets, or raw authorization headers.

### Live External HTTPS Client Qualification Sign-Off Checklist

Before moving any client route above from `Pending live HTTPS test` to `Verified (live HTTPS)`, complete and record every step below against a real HTTPS Deft deployment:

1. **Clean profile & upgrade profile:** Verify both a fresh client connection (clean profile) and an existing pre-`0.3.0-preview.171` connection upgraded in place (upgrade profile). For T3 Code, verify both MCP gateway **on** and MCP gateway **off** per target provider.
2. **Identity verification:** Confirm the connected session resolves to the exact Deft member who created the grant and respects that member's space, project, and document visibility.
3. **Constrained read-only refusal:** Connect with a read-only grant (`read:workspace` only, without `write:workspace` or `approve:actions`) and confirm workspace write and approval-decision tools are withheld and refused if called directly (while read-only approval listing remains permitted under `read:workspace`).
4. **Single-effect write verification:** Connect with write permission and execute one bounded write (for example, creating a task or posting a message) and verify exactly one workspace mutation occurs with no duplicate side effects.
5. **Refresh, revocation, and reconnect:** Verify OAuth token refresh (where supported), immediate refusal after revoking the connection in **Settings → Personal AI connections**, and clean recovery after re-authorizing.
6. **Dated evidence capture:** Record client app version, OS/host, test date, profile (`core` / `work` / `full`), and pass/fail notes per route before updating the table above.

## 2. Shared Agent Bridge & Channel v2 Compatibility (`deft.agent_channel.v2`)

| Integration Surface | Protocol / Endpoint | Version / Compatibility | Server Contract & Automated Tests | Live External Runtime Qualification |
| --- | --- | --- | --- | --- |
| **[`@deft/agent-bridge`](agent-bridge.md)**, served by each workspace at `/downloads/` (provider-neutral client, worker, and personal CLI runners: `--probe`, `--echo`, `--claude-code`, and OpenAI CLI mode) | `deft.agent_channel.v2` over HTTPS | `v0.3.0-preview.171` (`@deft/agent-bridge` `0.1.0`) | `Verified (automated)` | `Pending live HTTPS test` |
| **Hermes Integration** (`integrations/hermes`) | `deft.agent_channel.v2` + `/api/mcp/hermes/v1` | Not part of this release; no compatibility claim | Source checks only | Not tested |

Shared Agent Channel v2 capabilities maintained in `v0.3.0-preview.171`:

- Single-flight claims, renewable leases, fencing tokens, terminal outcomes, unified manual and Channel v2 work leases, identity-bound MCP, private channel-test reply targets, repeat-assignment revision tracking, and runtime reconciliation/attestation.
- Schema head is `0.3.0-preview.171.4`; existing Channel v2 tables require no migration from `v0.3.0-preview.170`.

## 3. Feature & Rollback Flags

Each capability family in `v0.3.0-preview.171` is controlled independently via environment variable (`true`/`1`/`on` or `false`/`0`/`off`) without affecting ordinary chat, tasks, documents, or standard approval flows:

| Environment Variable | Default | Behaviour |
| --- | --- | --- |
| `DEFT_MCP_COMPACT_PROFILES` | `true` (default ON) | Enables `?profile=core` and `?profile=work` compact tool narrowing on `/api/mcp/v1`. When set to `false` (`0` / `off`), requests degrade cleanly to `full` without expanding token permissions. |
| `DEFT_AGENT_THREAD_FOLLOW` | `true` (default ON) | Enables implicit single-employee thread follow-up wakes on unaddressed thread replies. When set to `false` (`0` / `off`), suppresses implicit follow-ups while explicit `@mentions` continue unchanged. |
| `DEFT_EXTERNAL_DECISION_CARDS` | `false` (default OFF / opt-in) | Opt-in gate for 4-state voluntary external decision proposal cards (`Accepted`, `Authorized`, `Reported`, `Verified`). Off by default; set to `true` (`1` / `on`) to allow creation of new voluntary external decision proposal cards while existing in-flight decisions remain visible and settleable and standard workspace approvals continue working normally. |
