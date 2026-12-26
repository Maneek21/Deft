# Connect your first AI client

For Deft v0.3.0-preview.171.5.

## Choose the identity

A personal MCP connection acts as **you**. It can access only what your account and granted scopes allow. It does not create an agent employee.

Start with read access. Personal write-enabled connections can change data without entering Defty's approval queue.

## 1. Create the connection

Sign in to Deft and open **Settings → Personal AI connections**. Choose the client you use and follow its connection instructions. Prefer OAuth when supported; otherwise create a scoped personal token and store it in the client's credential settings.

The endpoint is `https://your-deft.example.com/api/mcp/v1`. Use the URL shown by your installation. A hosted client needs a reachable HTTPS deployment; it cannot access a server running only on your laptop's localhost.

For this exercise you need `read:workspace` and `read:tasks`. **Read and answer** includes them with the other read permissions and allows no writing, so pick it on purpose if you want read-only access. Claude Desktop and ChatGPT web start with it. A custom client starts with **Choose individually** and the same read permissions. The other clients start with **Collaborate in work**, which also lets the client create and update tasks and app records, post messages, and edit the wiki, and **Script** starts with **Operate the workspace**. To grant only these two, choose **Choose individually** and turn on just those. See the guides for [Claude.ai](https://deft.ing/docs/claude-online/), [Claude Desktop](https://deft.ing/docs/claude-desktop/), [Claude Code](https://deft.ing/docs/claude-code/), or [Cursor and Codex](https://deft.ing/docs/cursor-codex/) for client-specific setup.

## 2. Test a read

Ask the client:

> List my tasks in Deft. Include each task's title, status, and task key. Do not change anything.

Compare one result with the same task in Deft. If you followed the workspace tutorial, look for **Draft the launch checklist**.

**Check:** the client returns real tasks you can open, with matching details. An empty result may be correct if your account has no assigned tasks or cannot access that project.

## 3. Add writes only when needed

If you want task creation, you need `write:tasks`. A token's permissions can't be changed after it is created, so create a new token with `write:tasks` (or authorize OAuth again with it) and revoke the old one. Then ask for one clearly named test task in a specific project and verify it in Deft. The write runs with your authority; it is not waiting for an employee approval card.

Developers can follow the [MCP task example](mcp-task-example.md) for exact tool arguments and retry behavior.

## 4. Revoke the connection

Return to **Settings → Personal AI connections** and revoke the test connection when finished. Try another task read from the client: it should require a new authorization or fail authentication.

If the connection fails, check the endpoint, token or OAuth grant, required scopes, and network reachability. Keep tokens out of prompts and support screenshots.
