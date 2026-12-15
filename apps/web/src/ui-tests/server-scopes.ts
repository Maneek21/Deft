// The permissions the server offers an outside app, read from its own source, so a name added there reaches the tests.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../../api/src/lib/oauth-mcp.ts', import.meta.url), 'utf8');

export function serverScopes(name: 'REMOTE_MCP_AUTHORIZATION_SCOPES' | 'REMOTE_MCP_DEFAULT_READ_SCOPES'): string[] {
  const lists = [...source.matchAll(/^export const (REMOTE_MCP_\w*SCOPES) = (\[[^\]]*\]) as const;/gm)];
  const script = lists.map(([, list, body]) => `const ${list} = ${body};`).join('\n');
  return [...(runInNewContext(`${script}\n${name};`) as string[])];
}
