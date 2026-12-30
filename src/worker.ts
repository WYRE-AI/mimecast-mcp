/**
 * Cloudflare Worker entry point for Mimecast MCP server
 * Stateless — one transport per request.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
 *
 * Credentials come from X-Mimecast-Client-ID, X-Mimecast-Client-Secret and
 * optional X-Mimecast-Region in gateway mode, or Worker bindings by default.
 * Each request passes credentials explicitly without mutating process.env.
 * Only exact origins in CORS_ALLOWED_ORIGINS receive a CORS origin header.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { getDomainHandler, getAvailableDomains } from './domains/index.js';
import { isDomainName, type DomainName } from './utils/types.js';
import { buildCredentials, type MimecastCredentials } from './utils/client.js';
import { registerResourceHandlers } from './resources.js';
import { logger } from './utils/logger.js';
import { S2S_HEADER, verifyS2sHeader } from './s2s-verify.js';

/** Worker bindings: vendor credentials, AUTH_MODE, CONDUIT_S2S_SECRET, CORS_ALLOWED_ORIGINS and the local-development flag MCP_ALLOW_INSECURE_DEV. */
export interface Env {
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  MIMECAST_CLIENT_ID?: string;
  MIMECAST_CLIENT_SECRET?: string;
  MIMECAST_REGION?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'replace-with-a-real-secret',
  'your-s2s-secret',
  'your-secret',
  'changeme',
  'change-me',
  'placeholder',
  'secret',
  'example',
  'replace-me',
  's2s-secret',
]);

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Mimecast-Client-ID, X-Mimecast-Client-Secret, X-Mimecast-Region',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete('Access-Control-Allow-Origin');
  if (env.CORS_ALLOWED_ORIGINS?.trim() &&
      !headers.get('Vary')?.split(',').some((value) => value.trim().toLowerCase() === 'origin')) {
    headers.append('Vary', 'Origin');
  }
  const origin = request.headers.get('Origin');
  if (
    origin &&
    origin !== '*' &&
    env.CORS_ALLOWED_ORIGINS?.split(',').some((entry) => entry.trim() === origin)
  ) {
    headers.set('Access-Control-Allow-Origin', origin);

  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function createMcpServer(creds?: MimecastCredentials): Promise<Server> {
  const server = new Server(
    { name: 'mimecast-mcp', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } }
  );

  // MCP Apps (SEP-1865): serve the ui:// message-card resource
  registerResourceHandlers(server);

  const navigateTool: Tool = {
    name: 'mimecast_navigate',
    description: 'Show available tools for a Mimecast domain (messages, threats, queue). Discovery aid; all tools are callable directly without navigating.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', enum: getAvailableDomains() },
      },
      required: ['domain'],
    },
  };

  const statusTool: Tool = {
    name: 'mimecast_status',
    description: 'Show credential status. All tools are available at all times.',
    inputSchema: { type: 'object', properties: {} },
  };

  const allDomainTools: Tool[] = [];
  const toolToDomain = new Map<string, DomainName>();
  for (const domain of getAvailableDomains()) {
    const handler = await getDomainHandler(domain);
    for (const tool of handler.getTools()) {
      allDomainTools.push(tool);
      toolToDomain.set(tool.name, domain);
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [navigateTool, statusTool, ...allDomainTools],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      if (name === 'mimecast_navigate') {
        const domain = (args as { domain: string }).domain;
        if (!isDomainName(domain)) {
          return { content: [{ type: 'text', text: `Invalid domain: ${domain}` }], isError: true };
        }
        const handler = await getDomainHandler(domain);
        const tools = handler.getTools().map(t => `- ${t.name}: ${t.description}`).join('\n');
        return { content: [{ type: 'text', text: `Tools in ${domain} domain (all callable directly):\n\n${tools}` }] };
      }

      if (name === 'mimecast_status') {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              mode: 'flat',
              toolCount: allDomainTools.length,
              credentials: { configured: !!creds, region: creds?.region },
            }, null, 2),
          }],
        };
      }

      const domain = toolToDomain.get(name);
      if (domain) {
        const handler = await getDomainHandler(domain);
        // Pass per-request creds; handler passes them to getClient()
        return await handler.handleCall(name, (args as Record<string, unknown>) ?? {}, creds);
      }

      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Tool call failed', { tool: name, error: message });
      return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
    }
  });

  return server;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
} satisfies ExportedHandler<Env>;

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  if (pathname === '/health' || pathname === '/healthz') {
    return json({
      status: 'ok',
      transport: 'cloudflare-worker',
      timestamp: new Date().toISOString(),
    });
  }

  if (pathname !== '/mcp') {
    return json({ error: 'Not found', endpoints: ['/mcp', '/health', '/healthz'] }, 404);
  }

  const secret = env.CONDUIT_S2S_SECRET?.trim() ?? '';
  if (
    (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
    KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
    (!secret && env.MCP_ALLOW_INSECURE_DEV !== '1')
  ) {
    return json({ error: 'CONDUIT_S2S_SECRET is not configured with a real secret.' }, 503);
  }
  if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
    return json({
      error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
    }, 401);
  }

  if (env.AUTH_MODE && env.AUTH_MODE !== 'env' && env.AUTH_MODE !== 'gateway') {
    return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
  }

  let creds: MimecastCredentials | undefined;
  if (env.AUTH_MODE === 'gateway') {
    creds = buildCredentials(
      request.headers.get('X-Mimecast-Client-ID') ?? undefined,
      request.headers.get('X-Mimecast-Client-Secret') ?? undefined,
      request.headers.get('X-Mimecast-Region') ?? undefined,
    ) ?? undefined;
    if (!creds) {
      return json({
        error: 'Missing credentials',
        message: 'Gateway mode requires X-Mimecast-Client-ID and X-Mimecast-Client-Secret headers',
      }, 401);
    }
  } else {
    creds = buildCredentials(env.MIMECAST_CLIENT_ID, env.MIMECAST_CLIENT_SECRET, env.MIMECAST_REGION) ?? undefined;
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
  });
  const server = await createMcpServer(creds);
  await server.connect(transport);
  return transport.handleRequest(request);
}
