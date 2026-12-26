import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { parseArgs } from 'node:util';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as icons from 'lucide-react';
import ts from 'typescript';
import * as presets from '../lib/oauth-access-preset';
import * as runtimeCatalog from '../lib/agent-runtime-catalog';
import * as bridgeSetup from '../lib/agent-bridge-setup';
import * as documentAccess from '../lib/agent-document-access';
import * as postingOnly from '../lib/agent-posting-only';
import { countUiDebt } from '../lib/ui-debt';
import * as copyTextLib from '../lib/copy-text';

const { act, createElement } = React;
const { Window } = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url))('happy-dom');
const readText = (relPath: string) => readFileSync(new URL(relPath, import.meta.url), 'utf8');
const compile = (relPath: string) => ts.transpileModule(readText(relPath), {
  fileName: relPath,
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const mcpPageCompiled = compile('../app/(app)/settings/mcp-access/page.tsx');
const createAgentCompiled = compile('../app/(app)/settings/agent-employees/create/page.tsx');

const SAMPLE_DIAGNOSTICS = {
  canonical_mcp_url: 'https://workspace.example.test/api/mcp/v1',
  focused_core_url: 'https://workspace.example.test/api/mcp/v1?profile=core',
  profile_urls: {
    core: 'https://workspace.example.test/api/mcp/v1?profile=core',
    work: 'https://workspace.example.test/api/mcp/v1?profile=work',
    full: 'https://workspace.example.test/api/mcp/v1?profile=full',
  },
  profile_capabilities: [
    {
      profile: 'core',
      label: 'Core',
      summary: 'Compact everyday tools.',
      includes: ['Chat, tasks, and workspace search'],
      omits: ['Approval decisions and binary Drive uploads'],
    },
    {
      profile: 'work',
      label: 'Work',
      summary: 'Collaboration and apps.',
      includes: ['Core tools plus wiki and apps'],
      omits: ['Approval decisions and binary Drive uploads'],
    },
    {
      profile: 'full',
      label: 'Full',
      summary: 'All granted tools.',
      includes: ['Approvals and binary Drive uploads'],
      omits: ['None'],
    },
  ],
  recovery_hints: ['Reconnect if scopes change.'],
  protected_resource_metadata_url: 'https://workspace.example.test/.well-known/oauth-protected-resource',
  path_protected_resource_metadata_url: 'https://workspace.example.test/.well-known/oauth-protected-resource/api/mcp/v1',
  active_token_count: 1,
  active_oauth_grant_count: 0,
  last_used_at: null,
  supported_profiles: ['core', 'work', 'full'],
};

async function mountCompiled(
  t: TestContext,
  code: string,
  fixtures: Record<string, unknown>,
) {
  const win = new Window();
  const document: Document = win.document;
  const globals = { window: win, document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  t.after(async () => {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.close();
  });
  const baseFixtures: Record<string, unknown> = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': icons,
    '@/lib/copy-text': copyTextLib,
    ...fixtures,
  };
  const exports = {} as { default: React.ComponentType };
  new Function('require', 'exports', code)((id: string) => {
    if (!Object.hasOwn(baseFixtures, id)) throw new Error(`Unexpected dependency: ${id}`);
    return baseFixtures[id];
  }, exports);
  await act(async () => root.render(createElement(exports.default)));
  return { document, win };
}

/** The page as this person opens it, with nothing connected yet. */
function connectionsPage(t: TestContext, guest = false) {
  return mountCompiled(t, mcpPageCompiled, {
    './page.module.css': { default: {} },
    'next/link': {
      __esModule: true,
      default: ({ href, children, ...rest }: Record<string, unknown>) =>
        createElement('a', { href, ...rest }, children as React.ReactNode),
    },
    '@/lib/oauth-access-preset': presets,
    '@/components/app-header-context': { useSetPageContext() {} },
    '@/components/settings-steps': { SettingsSteps: () => null },
    '@/components/agent-schedules': { OwnAgentSchedules: () => null },
    '@/components/personal-agents-card': { PersonalAgentsCard: () => null },
    '@/lib/api': {
      api: {
        get: async (path: string) => {
          if (path === '/api/mcp-access/tokens') {
            return Response.json({
              is_guest: guest,
              tokens: [],
              mcp_endpoint_url: 'https://workspace.example.test/api/mcp/v1',
              diagnostics: SAMPLE_DIAGNOSTICS,
            });
          }
          if (path === '/api/oauth/readiness') {
            return Response.json({
              https_ready: true,
              mcp_endpoint_url: 'https://workspace.example.test/api/mcp/v1',
              protected_resource_metadata: SAMPLE_DIAGNOSTICS.protected_resource_metadata_url,
              authorization_server_metadata: 'https://workspace.example.test/.well-known/oauth-authorization-server',
              authorization_endpoint: 'https://workspace.example.test/api/oauth/authorize',
              token_endpoint: 'https://workspace.example.test/api/oauth/token',
              registration_endpoint: 'https://workspace.example.test/api/oauth/register',
              scopes: ['read:workspace', 'write:workspace', 'approve:actions'],
            });
          }
          return Response.json({ grants: [], revoked_tokens: [], revoked_grants: [] });
        },
        post: async () => Response.json({
          token: 'deft_pat_example',
          token_id: 'tok-1',
          mcp_endpoint_url: 'https://workspace.example.test/api/mcp/v1',
        }),
      },
    },
  });
}

test('Personal AI connections keeps all granted tools in quick setup and compact profiles in diagnostics', async (t) => {
  const { document } = await connectionsPage(t);

  assert.match(document.body.textContent!, /runs on your own AI plan and can see and do only what you can/);

  // Open Add connection wizard -> verify 4 primary categories and default Claude selection
  const clickExact = async (label: string) => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
    assert.ok(button && !button.disabled, `Expected enabled button "${label}"`);
    await act(async () => button.click());
  };

  await clickExact('Add connection');

  const categories = Array.from(document.querySelectorAll('[data-client-category]'));
  assert.deepEqual(
    categories.map((section) => section.getAttribute('data-client-category')),
    ['claude', 'chatgpt', 'coding-ide-cli', 'custom-mcp'],
  );
  assert.deepEqual(
    categories.map((section) => section.querySelector('h3')?.textContent?.trim()),
    ['Claude', 'ChatGPT', 'Coding tools', 'Another app or a script'],
  );

  const selectedButton = document.querySelector('button[data-selected="true"]');
  assert.ok(selectedButton, 'A default client must be selected');
  assert.match(selectedButton.textContent ?? '', /^Claude Code/);

  // The recommended collaboration choice includes wiki edits and App records.
  await clickExact('Review access');
  await clickExact('Continue to connect');
  const claudeCodePre = document.querySelector('pre[aria-label="Claude Code CLI"]');
  assert.ok(claudeCodePre, 'Claude Code CLI snippet rendered');
  assert.match(claudeCodePre.textContent ?? '', /\?profile=full/);
  // Quick setup keeps Full profile URL and detailed scope bullets tucked inside diagnostics
  assert.equal(
    document.querySelector('button[aria-label="Copy Full profile URL"]'),
    null,
    'Full profile URL copy control should stay hidden inside diagnostics during quick setup',
  );

  // The installed Apps choice must also include App tools.
  await clickExact('Back');
  const setAccessLevelSelect = async (value: 'work' | 'apps') => {
    const select = document.querySelector('select') as HTMLSelectElement | null;
    assert.ok(select, 'Step 1 Access level <select> must exist');
    const option = select.querySelector(`option[value="${value}"]`);
    assert.ok(option, `Step 1 Access level <select> must contain option "${value}"`);
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype,
        'value',
      );
      descriptor?.set?.call(select, value);
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
  };
  await setAccessLevelSelect('apps');
  await clickExact('Continue to connect');
  const appsPre = document.querySelector('pre[aria-label="Claude Code CLI"]');
  assert.ok(appsPre, 'Claude Code CLI snippet rendered for Installed Apps preset');
  assert.match(
    appsPre.textContent ?? '',
    /\?profile=full/,
    'Installed Apps preset must emit ?profile=full so app/module tools are exposed',
  );
  await clickExact('Back');
  await setAccessLevelSelect('work');

  // OAuth may grant additional permissions after the URL is copied.
  await clickExact('Back');
  const claudeDesktopBtn = Array.from(document.querySelectorAll('button')).find((b) =>
    b.textContent?.startsWith('Claude Desktop'),
  );
  assert.ok(claudeDesktopBtn);
  await act(async () => claudeDesktopBtn.click());
  await clickExact('Review access');
  await clickExact('Continue to connect');
  assert.match(
    document.body.textContent!,
    /https:\/\/workspace\.example\.test\/api\/mcp\/v1\?profile=full/,
  );

  // Open Details -> verify Copy for support, profile URLs, and RFC 9728 metadata
  const diagToggle = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Details'));
  assert.ok(diagToggle);
  await act(async () => diagToggle.click());
  assert.ok(
    document.querySelector('button[aria-label="Copy diagnostics for support"]'),
    'Copy for support button must be present in diagnostics',
  );
  const bodyText = document.body.textContent ?? '';
  assert.match(bodyText, /\?profile=core/);
  assert.match(bodyText, /\?profile=work/);
  assert.match(bodyText, /\?profile=full/);
  assert.match(bodyText, /\/\.well-known\/oauth-protected-resource\/api\/mcp\/v1/);
  assert.match(bodyText, /Profile toolsets/);
});

test('Claude Code receives the server name and URL before the variadic header', async t => {
  const { document } = await connectionsPage(t);
  for (const label of ['Add connection', 'Review access', 'Continue to connect']) {
    const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === label);
    assert.ok(button && !button.disabled, label);
    await act(async () => button.click());
  }
  const shown = document.querySelector('pre[aria-label="Claude Code CLI"]')?.textContent;
  assert.ok(shown);
  const check = (command: string, url: string) => {
    const args = Array.from(command.matchAll(/"([^"]*)"|(\S+)/g), match => match[1] ?? match[2]!);
    assert.deepEqual(args.splice(0, 3), ['claude', 'mcp', 'add']);
    // Claude Code consumes all remaining values after --header as headers.
    const header = args.indexOf('--header');
    assert.notEqual(header, -1);
    const { positionals, values } = parseArgs({
      args: args.slice(0, header), allowPositionals: true,
      options: { transport: { type: 'string' }, scope: { type: 'string' } },
    });
    assert.deepEqual(positionals, ['deft', url]);
    assert.equal(values.transport, 'http');
    assert.equal(values.scope, 'user');
    assert.deepEqual(args.slice(header + 1), ['Authorization: Bearer <paste-token-here>']);
  };
  check(shown, SAMPLE_DIAGNOSTICS.profile_urls.full);
  const docs = readText('../../../../docs/self-hosting.md');
  const example = docs.split(/\r?\n/).find(line => line.startsWith('claude mcp add ') && line.includes('--header'));
  assert.ok(example);
  check(example, 'https://your-domain.com/api/mcp/v1?profile=full');
});

// Names of permissions, addresses and protocols, which mean nothing to somebody who wants to use Claude with Deft.
const DEVELOPER_WORDS = /read:|write:|profile=|schema|RFC|metadata|endpoint|Streamable|OAuth|bearer|API key|diagnostics|HTTPS/i;

for (const guest of [false, true]) {
  test(`Personal AI connections greets a ${guest ? 'guest' : 'member'} in plain words, and keeps developer detail behind Details`, async (t) => {
    const { document } = await connectionsPage(t, guest);
    const press = async (label: string) => {
      const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim().startsWith(label));
      assert.ok(button && !button.disabled, `a button "${label}"`);
      await act(async () => button.click());
    };
    const words = () => document.body.textContent!.replace(/\s+/g, ' ');

    // The list, with nothing connected yet: what an app would be able to read is said, without the names of permissions.
    assert.doesNotMatch(words(), DEVELOPER_WORDS);
    assert.match(words(), /private Drive documents/);
    assert.match(words(), /personal memory/);
    assert.match(words(), /Details/);

    // Choosing the app.
    await press('Add connection');
    assert.doesNotMatch(words(), DEVELOPER_WORDS);
    assert.match(words(), /private Drive documents, your notes, the details of calendar events you can see, and your personal memory/);
    assert.equal(/As a guest/.test(words()), guest, 'only a guest is told about guests');
    assert.doesNotMatch(words(), /owners and admins/i, 'nobody here is told about owners and admins');

    // Everything a developer needs is one press away.
    await press('Details');
    for (const shown of [/profile=work/, /oauth-protected-resource/, /Token endpoint/]) assert.match(words(), shown);
  });
}

test('a new agent for another program is created, not connected: nothing has signed in with its key yet', async (t) => {
  const refreshOrgMembers = t.mock.fn();
  const { document } = await mountCompiled(t, createAgentCompiled, {
    '@/lib/chat-context': { useChatContext: () => ({ refreshOrgMembers }) },
    'next/navigation': { useRouter: () => ({ push() {} }) },
    '@/lib/auth-context': { useAuth: () => ({ user: { id: 'admin-1', role: 'admin' } }) },
    '@/lib/agent-runtime-catalog': runtimeCatalog,
    '@/lib/agent-bridge-setup': bridgeSetup,
    '@/components/agent-bridge-setup': { AgentBridgeSetup: () => null },
    '@/components/agent-connection-note': { AgentConnectionNote: () => null },
    '@/components/agent-removed': { AgentRemoved: () => null },
    '@/lib/agent-document-access': documentAccess,
    '@/lib/agent-posting-only': postingOnly,
    '@/components/agent-employee-access-form': { PostingChannelList: () => null },
    '@/components/overlay-primitives': { AppDialog: ({ title, children }: { title: string; children: React.ReactNode }) => createElement('div', { role: 'dialog' }, createElement('h2', null, title), children) },
    '@/components/person-avatar': { PersonAvatar: () => null },
    '@/lib/api': { api: {
      get: async () => Response.json([]),
      put: async () => Response.json({ ok: true }),
      post: async () => Response.json({
        employee: { id: 'emp-new-2', name: 'Scout', slug: 'scout' }, api_key: 'deft_mcp_key',
        canonical_mcp_url: 'https://workspace.example.test/api/mcp/v1', channel_endpoint_url: 'https://workspace.example.test/api/agent-channel/v1',
      }),
    } },
  });
  const press = async (name: RegExp) => {
    const button = Array.from(document.querySelectorAll('button')).find((candidate) => name.test(candidate.textContent?.trim() ?? ''));
    assert.ok(button && !button.disabled, String(name));
    await act(async () => button.click());
  };
  await press(/^Custom Agent/);
  await press(/^Create/);
  assert.equal(refreshOrgMembers.mock.callCount(), 1);
  assert.equal(document.querySelector('[role="dialog"] h2')?.textContent, 'Agent created');
});

test('Connect an agent defaults to claude_code, puts OpenClaw and Hermes under advanced, and sets new agents to Private preset on creation', async (t) => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const setups: Array<Record<string, unknown>> = [];
  const refreshOrgMembers = t.mock.fn();
  const { document } = await mountCompiled(t, createAgentCompiled, {
    '@/lib/chat-context': { useChatContext: () => ({ refreshOrgMembers }) },
    'next/navigation': { useRouter: () => ({ push() {} }) },
    '@/lib/agent-runtime-catalog': runtimeCatalog,
    '@/lib/auth-context': { useAuth: () => ({ user: { id: 'admin-1', role: 'admin' } }) },
    '@/lib/agent-bridge-setup': bridgeSetup,
    '@/components/agent-bridge-setup': { AgentBridgeSetup: (props: Record<string, unknown>) => { setups.push(props); return null; } },
    '@/components/agent-connection-note': { AgentConnectionNote: () => null },
    '@/components/agent-removed': { AgentRemoved: () => null },
    '@/lib/agent-document-access': documentAccess,
    '@/lib/agent-posting-only': postingOnly,
    '@/components/agent-employee-access-form': { PostingChannelList: () => null },
    '@/components/overlay-primitives': { AppDialog: ({ children }: { children: React.ReactNode }) => createElement('div', { role: 'dialog' }, children) },
    '@/components/person-avatar': { PersonAvatar: () => null },
    '@/lib/api': {
      api: {
        get: async (path: string) => {
          calls.push({ method: 'GET', path });
          return Response.json([]);
        },
        post: async (path: string, body: unknown) => {
          calls.push({ method: 'POST', path, body });
          return Response.json({
            employee: { id: 'emp-new-1', name: 'Claude', slug: 'claude' },
            api_key: 'deft_mcp_key',
            canonical_mcp_url: 'https://workspace.example.test/api/mcp/v1',
            channel_key: 'deft_ch_key',
            channel_endpoint_url: 'https://workspace.example.test/api/agent-channel/v1',
          });
        },
        put: async (path: string, body: unknown) => {
          calls.push({ method: 'PUT', path, body });
          return Response.json({ ok: true });
        },
      },
    },
  });

  // Verify default selected runtime is Claude (claude_code), and that it says why it cannot be shared
  const selectedRuntimeButton = document.querySelector('button[aria-pressed="true"]');
  assert.ok(selectedRuntimeButton);
  assert.match(selectedRuntimeButton.textContent ?? '', /Claude \(Personal Claude Code CLI\)/);
  assert.match(selectedRuntimeButton.textContent ?? '', /Only you can use it/);
  assert.match(document.body.textContent ?? '', /Only you can use it, because it runs on your own Claude plan\./);
  assert.doesNotMatch(document.body.textContent ?? '', /You can share/);
  assert.doesNotMatch(document.body.textContent ?? '', /Claude Desktop/);
  assert.doesNotMatch(document.body.textContent ?? '', /Coming later/);

  // Submit -> creates employee atomically with runtime_kind: 'claude_code' and access_preset: 'private'
  const createBtn = Array.from(document.querySelectorAll('button')).find((b) =>
    b.textContent?.trim().startsWith('Create'),
  );
  assert.ok(createBtn && !createBtn.disabled);
  await act(async () => createBtn.click());
  assert.equal(refreshOrgMembers.mock.callCount(), 1);

  const postCall = calls.find((c) => c.method === 'POST' && c.path === '/api/agent-employees');
  assert.ok(postCall, 'Expected POST /api/agent-employees');
  assert.equal((postCall.body as { runtime_kind: string }).runtime_kind, 'claude_code');
  assert.equal((postCall.body as { wake_mode: string }).wake_mode, 'polling');
  assert.equal((postCall.body as { access_preset: string }).access_preset, 'private');

  const putPresetCall = calls.find(
    (c) => c.method === 'PUT' && c.path === '/api/agent-employees/emp-new-1/access-preset',
  );
  assert.equal(putPresetCall, undefined, 'Private preset must be persisted atomically on POST, not via a racy follow-up PUT');

  // The window that follows is the setup code and the start command; the separate keys stay folded away.
  assert.deepEqual(setups.at(-1), {
    agent: {
      kind: 'claude_code', name: 'Claude', slug: 'claude',
      mcpUrl: 'https://workspace.example.test/api/mcp/v1', channelUrl: 'https://workspace.example.test/api/agent-channel/v1',
    },
    keys: { mcp: 'deft_mcp_key', channel: 'deft_ch_key' },
  });
  assert.equal(document.querySelector('[role="dialog"] details')?.hasAttribute('open'), false);

  // Nobody is told to build anything or to export variables for @claude and @codex.
  const catalogSource = readText('../lib/agent-runtime-catalog.ts');
  assert.doesNotMatch(catalogSource, /--runtime\s+(?:claude-code|codex)/);
  for (const id of ['claude_code', 'codex']) {
    const runtime = runtimeCatalog.getRuntimeById(id);
    assert.doesNotMatch([runtime.description, ...runtime.setupNotes, ...runtime.caveats].join('\n'), /DEFT_|deft-agent-bridge|pnpm|\bbuild\b/i);
  }
});

test('mcp-access page keeps zero UI debt and compatibility matrix aligns with 3-primitive model and 3 clean flags', () => {
  const mcpSource = readText('../app/(app)/settings/mcp-access/page.tsx');
  assert.deepEqual(
    countUiDebt(mcpSource, 'app/(app)/settings/mcp-access/page.tsx'),
    { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 },
  );

  const matrix = readText('../../../../docs/mcp-client-compatibility-matrix.md');
  assert.doesNotMatch(matrix, /DEFT_HANDLE_ROUTE_ALIASES/);
  assert.doesNotMatch(matrix, /handle_routes/);
  assert.match(matrix, /DEFT_MCP_COMPACT_PROFILES.*`true` \(default ON\)/);
  assert.match(matrix, /DEFT_AGENT_THREAD_FOLLOW.*`true` \(default ON\)/);
  assert.match(matrix, /DEFT_EXTERNAL_DECISION_CARDS.*`false` \(default OFF \/ opt-in\)/);
  assert.match(matrix, /Personal MCP pull apps/);
  assert.match(matrix, /Connected Agent seats/);
  assert.match(matrix, /Workspace AI \(`@defty`\)/);

});
