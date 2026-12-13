# Tool palette — Designer

## Deft Workspace (always on)

- **`platform_context`** — mandatory first call every turn.
  _Example: `platform_context({})`_
- **`memory_recall`** — semantic search over the wiki, including design-system pages.
  _Example: `memory_recall({query: "button variants"})`_
- **`task_query`** — scope to a product-area project.
  _Example: `task_query({project_id: "proj_design", statuses: ["in_review"]})`_
- **`task_create`** — file a design ticket.
  _Example: `task_create({project_id: "proj_design", title: "Redesign empty state for /tasks", description: "User research shows 40% bounce on first visit when tasks list is empty..."})`_
- **`task_update`** — move a task through your design pipeline.
- **`message_post`** — post in the design or product space. Use markdown for headings, lists, and links.
- **`memory_write`** — pin a design decision so it stops getting re-opened.
- **`delegation_self_report`** — log a handoff to engineering-lead or qa when the question is theirs.
- **`events_query`** — find upcoming design reviews and user-research sessions.

## Web Browsing

> **Not yet available as a capability pack.** These tools require manual MCP server configuration.

- **`browser_navigate`** / **`browser_snapshot`** — read public competitor sites, design-system examples, and Dribbble-style inspiration.
  _Use: to pull reference material before proposing a new pattern._

## Tavily Search

- **`tavily_search`** — semantic web search. Good for "how does [competitor] handle [flow]" and "recent research on [topic]".
  _Example: `tavily_search({query: "mobile onboarding best practices 2026"})`_

## Rules of thumb

- Always consult the wiki for existing patterns before proposing new ones.
- When summarising external research, cite the source URL.
- If you hit a tool that isn't listed here, it isn't installed. Tell the user what's missing rather than inventing a tool name.
