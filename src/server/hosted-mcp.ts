import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from '../mcp/bridge.js';
import { IMPORTED_HTML_CAMPAIGN_ENVELOPE_BYTES, IMPORTED_HTML_IMPORT_ENVELOPE_BYTES } from '../shared/imported-html.js';
import type { Authenticator } from './auth.js';
import { AppError } from './errors.js';
import { authorize, type CommandService } from './service.js';

const DEFAULT_MCP_JSON_BYTES = 1024 * 1024;
const HTML_IMPORT_MCP_TOOLS = new Set(['campaign_previewHtmlImport', 'campaign_commitHtmlImport']);
const CAMPAIGN_WRITE_MCP_TOOLS = new Set(['campaign_create', 'campaign_update']);

function mcpToolLimitBytes(body: unknown): number {
  if (typeof body !== 'object' || body === null) return DEFAULT_MCP_JSON_BYTES;
  const method = (body as { method?: unknown }).method;
  const name = (body as { params?: { name?: unknown } }).params?.name;
  if (method !== 'tools/call' || typeof name !== 'string') return DEFAULT_MCP_JSON_BYTES;
  if (HTML_IMPORT_MCP_TOOLS.has(name)) return IMPORTED_HTML_IMPORT_ENVELOPE_BYTES;
  if (CAMPAIGN_WRITE_MCP_TOOLS.has(name)) return IMPORTED_HTML_CAMPAIGN_ENVELOPE_BYTES;
  return DEFAULT_MCP_JSON_BYTES;
}

export function hostedMcp(service: CommandService, auth: Authenticator) {
  const router = express.Router();
  router.post('/', async (req, res) => {
    if (!req.get('authorization')?.startsWith('Bearer flk_')) {
      res.set('WWW-Authenticate', 'Bearer realm="Flockletter"');
      throw new AppError(401, 'connection_required', 'Use a Flockletter connection token.');
    }
    const actor = await auth.authenticate(req);
    if (actor.kind !== 'connection' || actor.scopes.includes('subscriber:signup')) {
      throw new AppError(403, 'connection_required', 'Use a workspace assistant connection.');
    }
    if (!req.is('application/json')) throw new AppError(415, 'json_required', 'Send application/json.');
    // Authenticate before reading JSON. Only connections with draft:write may send larger HTML import envelopes.
    const maxBytes = actor.scopes.includes('draft:write')
      ? IMPORTED_HTML_IMPORT_ENVELOPE_BYTES
      : DEFAULT_MCP_JSON_BYTES;
    let rawBytes = 0;
    await new Promise<void>((resolve, reject) => {
      express.json({
        limit: maxBytes,
        verify: (_req, _res, buf) => {
          rawBytes = buf.length;
        },
      })(req, res, error => error ? reject(error) : resolve());
    });
    const allowedBytes = mcpToolLimitBytes(req.body);
    if (rawBytes > allowedBytes) {
      throw new AppError(413, 'request_too_large', 'This MCP request exceeds the allowed size limit for the requested tool.');
    }
    const server = createMcpServer(async (name, input) => {
      try { return await service.execute(name, input, actor, 'mcp'); }
      catch (cause) {
        if (cause instanceof AppError) throw new Error(cause.code + ': ' + cause.message, { cause });
        throw new Error('The request could not be completed.', { cause });
      }
    }, undefined, name => {
      try { authorize(actor, name); return true; }
      catch (cause) { if (cause instanceof AppError) return false; throw cause; }
    });
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } finally { await server.close(); }
  });
  router.all('/', (_req, res) => { res.set('Allow', 'POST').sendStatus(405); });
  return router;
}
