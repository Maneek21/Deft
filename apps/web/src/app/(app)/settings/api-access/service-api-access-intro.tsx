import Link from 'next/link';

/**
 * Why Settings → Service API access lists keys but makes none. A key made
 * here (permission mcp:read or mcp:full) reached nothing: the deprecated
 * /mcp granted it no tools and /api/mcp/v1 does not accept it.
 */
export function ServiceApiAccessIntro() {
  const linkStyle = { color: 'var(--accent)' };
  return (
    <p className="text-[12px] mt-1 max-w-[560px]" style={{ color: 'var(--muted)' }}>
      Existing service keys, including those made with an agent employee, are listed below; you can turn them off or
      delete them. An agent&apos;s key that has ended can&apos;t be turned on again. New service keys are not created
      here, because they can&apos;t reach Deft&apos;s MCP endpoint. To connect a program that works as a shared
      teammate,{' '}
      <Link href="/settings/agent-employees" style={linkStyle}>add an agent employee</Link>. To connect an AI app that
      acts as you, use <Link href="/settings/mcp-access" style={linkStyle}>Personal AI connections</Link>.
    </p>
  );
}
