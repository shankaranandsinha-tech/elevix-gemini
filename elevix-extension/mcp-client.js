/* Elevix Agent – the MCP client: connects the agent to the clip server (elevix-clips/clip_server.py).
   MCP is JSON over HTTP: every request has an id, a method and params (lecture, part 3). The server says which
   tools it has, so no clip tool is written in this extension. */
(function (root) {
  'use strict';

  const SITE = 'http://127.0.0.1:8765';
  const PROTOCOL = '2026-07-28';
  // Who we are for the server: the viewer token may only read, the agent token may also change clips.
  // These are demo tokens for a server that only this computer can reach.
  const TOKENS = { full: 'agent-token', readOnly: 'viewer-token' };
  let nextId = 1;

  class ServerOff extends Error {}

  async function rpc(method, params, { readOnly = false, signal, timeoutMs = 90000 } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${readOnly ? TOKENS.readOnly : TOKENS.full}`,
      'MCP-Protocol-Version': PROTOCOL,
      'Mcp-Method': method
    };
    if (method === 'tools/call') headers['Mcp-Name'] = params.name;
    const body = {
      jsonrpc: '2.0', id: nextId++, method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'elevix-agent', version: chrome.runtime.getManifest().version },
          'io.modelcontextprotocol/clientCapabilities': {}
        }
      }
    };
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeoutMs);
    const onAbort = () => stop.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      let res;
      try {
        res = await fetch(`${SITE}/mcp`, { method: 'POST', headers, body: JSON.stringify(body), signal: stop.signal });
      } catch (e) {
        if (signal && signal.aborted) throw new Error('Stopped.');
        if (stop.signal.aborted) throw new Error(`The clip server did not answer within ${Math.round(timeoutMs / 1000)} seconds. Do not try again. Tell the user.`);
        throw new ServerOff('The clip server is not running. Tell the user to double-click start-clip-server.bat in the elevix-clips folder, then ask again.');
      }
      const reply = await res.json().catch(() => null);
      if (!reply) throw new Error(`The clip server refused the request (HTTP ${res.status}). Tell the user to restart the clip server.`);
      if (reply.error) throw new Error(`The clip server says: ${reply.error.message}`);
      return reply.result;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  // Discovery: what can this server do? Returns the tools in the same form as Elevix's own tools.
  async function listTools(options) {
    const { tools } = await rpc('tools/list', {}, { timeoutMs: 5000, ...options });
    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
      // a tool that is not clearly marked "only reads" counts as one that changes data
      readOnly: !!(t.annotations && t.annotations.readOnlyHint === true)
    }));
  }

  // One tool call. The model gets the text; a failed call becomes {"error": ...} that it can act on.
  async function callTool(name, args, options) {
    const result = await rpc('tools/call', { name, arguments: args }, options);
    const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (result.isError) return JSON.stringify({ error: text });
    try { JSON.parse(text); return text; } catch (e) { return JSON.stringify({ result: text }); }
  }

  root.ElevixMcp = { SITE, listTools, callTool, ServerOff };
})(typeof self !== 'undefined' ? self : this);
