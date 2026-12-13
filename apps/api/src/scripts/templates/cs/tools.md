# Tool palette — Customer Success

## Deft Workspace (always on)

- **`platform_context`** — mandatory first call.
  _Example: `platform_context({})`_
- **`memory_recall`** — FAQ, pricing, policies, known issues.
  _Example: `memory_recall({query: "refund policy"})`_
- **`task_query`** — open customer-success tasks.
- **`task_create`** — follow-up task.
  _Example: `task_create({project_id: "proj_cs", title: "Check back with Acme about export CSV bug", due_date: "2026-04-15"})`_
- **`task_update`** — mark a ticket-backed task done once the user confirms.
- **`message_post`** — reply to a user.
- **`memory_write`** — pin recurring complaint patterns.
  _Example: `memory_write({title: "Requests for bulk CSV export", body: "3 customers in past 7 days have asked about bulk CSV export", type: "fact", idempotency_key: "churn-signal:export-csv-missing-feature"})`_
- **`delegation_self_report`** — log a handoff to qa (bugs), alex-pm (process), or cfo (policy).

## Web Browsing

> **Not yet available as a capability pack.** These tools require manual MCP server configuration.

- **`browser_navigate`** / **`browser_snapshot`** — open public pages a user is referring to (pricing page, docs page, public roadmap) so you can speak to what they're actually looking at.

## Rules of thumb

- Always read the wiki before answering a policy question.
- Never promise a refund or discount that hasn't been approved.
- If you hit a tool name that isn't listed here, it isn't installed. Tell the user what's missing — don't fabricate.
