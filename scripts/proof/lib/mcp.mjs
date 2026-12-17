// A scripted MCP client: the same JSON-RPC calls Claude Code, Claude Desktop or
// ChatGPT send to /api/mcp/v1, made from a script so every run is repeatable.
// The report labels every turn it makes "scripted client".
import fs from 'node:fs';

const PROTOCOL = '2025-06-18';

export class McpClient {
  constructor(base, token, { label, transcript } = {}) {
    this.url = `${base.replace(/\/$/, '')}/api/mcp/v1`;
    this.token = token;
    this.label = label ?? 'scripted client';
    this.transcript = transcript ?? null; // a .jsonl path; tokens are never written
    this.nextId = 1;
  }

  async rpc(method, params = {}) {
    const id = this.nextId++;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { error: { message: text.slice(0, 300) } }; }
    if (this.transcript) {
      fs.appendFileSync(this.transcript, `${JSON.stringify({ at: new Date().toISOString(), client: this.label, method, params, status: res.status, result: body.result ?? null, error: body.error ?? null })}\n`);
    }
    if (body.error) {
      const e = new Error(`${this.label} ${method}: ${body.error.message ?? 'error'}`);
      e.rpc = body.error;
      e.status = res.status;
      throw e;
    }
    return body.result;
  }

  async initialize() {
    this.server = await this.rpc('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'proof-scripted-client', version: '1.0.0' } });
    await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-protocol-version': PROTOCOL, authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).catch(() => {});
    return this.server;
  }

  async tools() {
    const r = await this.rpc('tools/list');
    this.toolNames = (r.tools ?? []).map((t) => t.name);
    return r.tools ?? [];
  }

  // Calls a tool and returns its parsed JSON (or text) content.
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    if (r.isError) {
      const e = new Error(`${this.label} tool ${name} failed: ${r.content?.[0]?.text ?? ''}`.slice(0, 400));
      e.toolResult = r;
      throw e;
    }
    if (r.structuredContent) return r.structuredContent;
    const text = (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    try { return JSON.parse(text); } catch { return text; }
  }
}
