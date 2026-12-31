'use client';

import { useState, useEffect, useId, useRef } from 'react';
import { api } from '@/lib/api';
import { CheckCircle2, X } from 'lucide-react';
import { AppDialog } from '@/components/overlay-primitives';

type McpConnection = {
  id: string;
  name: string;
  transport: 'sse' | 'streamable-http' | 'stdio';
  server_url: string | null;
  stdio_command: string | null;
  stdio_args: string[] | null;
  auth_type: 'none' | 'api_key';
  has_credentials: boolean;
  credential_settings: {
    header_name: string;
    scheme: string | null;
    env_var: string;
  } | null;
  default_trust_tier: 'auto' | 'quick' | 'full';
};

type Props = {
  connection?: McpConnection | null;
  onClose: () => void;
  onSaved: () => void;
  prefill?: {
    name: string;
    transport: 'sse' | 'streamable-http' | 'stdio';
    server_url?: string;
    stdio_command?: string;
    stdio_args?: string[];
    auth_type?: 'none' | 'api_key';
    default_trust_tier?: 'auto' | 'quick' | 'full';
  } | null;
};

const TRUST_TIERS = [
  { value: 'auto', label: 'Auto-execute' },
  { value: 'quick', label: 'Quick-approve' },
  { value: 'full', label: 'Full-review' },
] as const;

const isSelfHosted = process.env.NEXT_PUBLIC_DEFT_SELF_HOSTED === 'true';

const TRANSPORT_OPTIONS = isSelfHosted
  ? (['streamable-http', 'sse', 'stdio'] as const)
  : (['streamable-http', 'sse'] as const);

export default function McpConnectionForm({ connection, onClose, onSaved, prefill }: Props) {
  const isEdit = !!connection;
  const fieldId = useId();
  const nameRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(connection?.name || prefill?.name || '');
  const [transport, setTransport] = useState<'sse' | 'streamable-http' | 'stdio'>(
    connection?.transport || prefill?.transport || 'streamable-http'
  );
  const [serverUrl, setServerUrl] = useState(connection?.server_url || prefill?.server_url || '');
  const [stdioCommand, setStdioCommand] = useState(connection?.stdio_command || prefill?.stdio_command || '');
  const [stdioArgs, setStdioArgs] = useState(connection?.stdio_args?.join(' ') || prefill?.stdio_args?.join(' ') || '');
  const [authType, setAuthType] = useState<'none' | 'api_key'>(
    connection?.auth_type === 'api_key' || prefill?.auth_type === 'api_key' ? 'api_key' : 'none'
  );
  const [apiKey, setApiKey] = useState('');
  const [headerName, setHeaderName] = useState(
    connection?.credential_settings?.header_name || 'Authorization'
  );
  const [authScheme, setAuthScheme] = useState(
    connection?.credential_settings?.scheme ?? 'Bearer'
  );
  const [envVar, setEnvVar] = useState(
    connection?.credential_settings?.env_var || 'MCP_API_KEY'
  );
  const [defaultTrustTier, setDefaultTrustTier] = useState<'auto' | 'quick' | 'full'>(
    connection?.default_trust_tier || prefill?.default_trust_tier || 'full'
  );

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [error, setError] = useState('');

  // Reset prefill values when prefill changes
  useEffect(() => {
    if (prefill && !connection) {
      setName(prefill.name);
      setTransport(prefill.transport);
      if (prefill.server_url) setServerUrl(prefill.server_url);
      if (prefill.stdio_command) setStdioCommand(prefill.stdio_command);
      if (prefill.stdio_args) setStdioArgs(prefill.stdio_args.join(' '));
      if (prefill.auth_type) setAuthType(prefill.auth_type);
      if (prefill.default_trust_tier) setDefaultTrustTier(prefill.default_trust_tier);
    }
  }, [prefill, connection]);

  const buildPayload = () => {
    const payload: Record<string, unknown> = {
      name,
      transport,
      default_trust_tier: defaultTrustTier,
      auth_type: authType,
    };

    if (transport === 'stdio') {
      payload.stdio_command = stdioCommand;
      payload.stdio_args = stdioArgs.trim() ? stdioArgs.trim().split(/\s+/) : [];
      payload.server_url = null;
    } else {
      payload.server_url = serverUrl;
      payload.stdio_command = null;
      payload.stdio_args = null;
    }

    if (authType === 'api_key' && apiKey) {
      payload.credential = {
        secret: apiKey,
        header_name: headerName,
        scheme: authScheme.trim() || null,
        env_var: envVar,
      };
    }

    return payload;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSaving(true);

    try {
      const payload = buildPayload();
      const res = isEdit
        ? await api.fetch(`/api/mcp-connections/${connection.id}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          })
        : await api.post('/api/mcp-connections', payload);

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to save');
      }

      onSaved();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!isEdit) return;
    setTesting(true);
    setTestResult(null);

    try {
      const res = await api.post(`/api/mcp-connections/${connection.id}/test`);
      const data = await res.json();

      if (data.success) {
        setTestResult({ success: true, message: `Connected successfully. ${data.tools_count} tool(s) discovered.` });
      } else {
        setTestResult({ success: false, message: data.error || 'Connection failed' });
      }
    } catch {
      setTestResult({ success: false, message: 'Network error' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <AppDialog
      headerActions={
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button flex-shrink-0">
          <X size={16} />
        </button>
      }
      onClose={onClose}
      title={isEdit ? 'Edit MCP Connection' : 'Add MCP Server'}
      width={512}
      initialFocusRef={nameRef}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {isEdit && (
              <button
                type="button"
                onClick={handleTest}
                disabled={testing}
                className="deft-btn deft-btn-secondary deft-btn-sm"
              >
                {testing ? 'Testing...' : 'Test Connection'}
              </button>
            )}
          </div>
          <div className="ml-auto flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onClose}
              className="deft-btn deft-btn-secondary deft-btn-sm"
            >
              Cancel
            </button>
            <button
              type="submit"
              form={`${fieldId}-form`}
              disabled={saving || !name.trim()}
              className="deft-btn deft-btn-primary deft-btn-sm"
            >
              {saving ? 'Saving...' : isEdit ? 'Update' : 'Add Server'}
            </button>
          </div>
        </div>
      }
    >
        {error && (
          <div
            role="alert"
            className="mb-4 px-3 py-2 text-[12px] rounded [overflow-wrap:anywhere]"
            style={{ background: 'var(--danger-subtle)', color: 'var(--on-surface)' }}
          >
            {error}
          </div>
        )}

        <form id={`${fieldId}-form`} onSubmit={handleSave} className="space-y-4">
          {/* Name */}
          <div>
            <label htmlFor={`${fieldId}-name`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
              Name
            </label>
            <input
              ref={nameRef}
              id={`${fieldId}-name`}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. My Zapier Server"
              required
              className="deft-input"
            />
          </div>

          {/* Transport Type */}
          <div>
            <span id={`${fieldId}-transport`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
              Transport Type
            </span>
            <div role="group" aria-labelledby={`${fieldId}-transport`} className="flex flex-wrap gap-2">
              {TRANSPORT_OPTIONS.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTransport(t)}
                  className="deft-chip"
                  aria-pressed={transport === t}
                >
                  {t === 'sse' ? 'SSE' : t === 'streamable-http' ? 'Streamable HTTP' : 'Stdio'}
                </button>
              ))}
            </div>
          </div>

          {/* Server URL (for SSE and Streamable HTTP) */}
          {transport !== 'stdio' && (
            <div>
              <label htmlFor={`${fieldId}-url`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                Server URL
              </label>
              <input
 id={`${fieldId}-url`}
                type="url"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
                required
                className="deft-input"
              />
            </div>
          )}

          {/* Stdio Command and Args */}
          {transport === 'stdio' && (
            <>
              <div>
                <label htmlFor={`${fieldId}-command`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                  Command
                </label>
                <input
 id={`${fieldId}-command`}
                  type="text"
                  value={stdioCommand}
                  onChange={(e) => setStdioCommand(e.target.value)}
                  placeholder="e.g. npx"
                  required
                  className="deft-input"
                />
              </div>
              <div>
                <label htmlFor={`${fieldId}-args`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                  Arguments (space-separated)
                </label>
                <input
 id={`${fieldId}-args`}
                  type="text"
                  value={stdioArgs}
                  onChange={(e) => setStdioArgs(e.target.value)}
                  placeholder="e.g. -y @modelcontextprotocol/server-filesystem /tmp"
                  className="deft-input"
                />
              </div>
            </>
          )}

          {/* Auth Type */}
          <div>
            <span id={`${fieldId}-auth`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
              Authentication
            </span>
            <div role="group" aria-labelledby={`${fieldId}-auth`} className="flex flex-wrap gap-2">
              {(['none', 'api_key'] as const).map((a) => (
                <button
                  key={a}
                  type="button"
                  onClick={() => setAuthType(a)}
                  className="deft-chip"
                  aria-pressed={authType === a}
                >
                  {a === 'none' ? 'None' : 'API Key'}
                </button>
              ))}
            </div>
          </div>

          {/* API Key input */}
          {authType === 'api_key' && (
            <div>
              <label htmlFor={`${fieldId}-key`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                API Key
              </label>
              <input
 id={`${fieldId}-key`}
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={isEdit ? '(unchanged)' : 'Enter API key'}
                required={!isEdit || !connection?.has_credentials}
                className="deft-input"
              />
              <p className="text-[11px] mt-1" style={{ color: 'var(--muted)' }}>
                Stored encrypted and never returned by the API.
              </p>

              {transport === 'stdio' ? (
                <div className="mt-3">
                  <label htmlFor={`${fieldId}-env`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                    Environment variable
                  </label>
                  <input
 id={`${fieldId}-env`}
                    type="text"
                    value={envVar}
                    onChange={(e) => setEnvVar(e.target.value)}
                    placeholder="MCP_API_KEY"
                    required
                    className="deft-input"
                  />
                </div>
              ) : (
                <div className="grid gap-3 mt-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor={`${fieldId}-header`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                      Header name
                    </label>
                    <input
 id={`${fieldId}-header`}
                      type="text"
                      value={headerName}
                      onChange={(e) => setHeaderName(e.target.value)}
                      placeholder="Authorization"
                      required
                      className="deft-input"
                    />
                  </div>
                  <div>
                    <label htmlFor={`${fieldId}-scheme`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
                      Scheme (optional)
                    </label>
                    <input
 id={`${fieldId}-scheme`}
                      type="text"
                      value={authScheme}
                      onChange={(e) => setAuthScheme(e.target.value)}
                      placeholder="Bearer"
                      className="deft-input"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Default Trust Tier */}
          <div>
            <label htmlFor={`${fieldId}-tier`} className="block text-[12px] font-medium mb-1.5" style={{ color: 'var(--foreground-secondary)' }}>
              Default Trust Tier
            </label>
            <select
 id={`${fieldId}-tier`}
              value={defaultTrustTier}
              onChange={(e) => setDefaultTrustTier(e.target.value as 'auto' | 'quick' | 'full')}
              className="deft-input w-auto"
            >
              {TRUST_TIERS.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </div>

          {/* Test Result */}
          {testResult && (
            <div
              role="status"
              className="flex items-start gap-2 px-3 py-2 text-[12px] rounded [overflow-wrap:anywhere]"
              style={{
                background: testResult.success ? 'var(--status-done-bg)' : 'var(--danger-subtle)',
                color: testResult.success ? 'var(--status-done-fg)' : 'var(--on-surface)',
              }}
            >
              {testResult.success && <CheckCircle2 size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
              <span className="min-w-0">{testResult.message}</span>
            </div>
          )}
        </form>
    </AppDialog>
  );
}
