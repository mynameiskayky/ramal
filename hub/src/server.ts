import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  originValidationResponse,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import { Agents } from './agents.ts';
import type { Sql } from './db.ts';
import { Sessions, type SessionSource } from './sessions.ts';
import { Tasks } from './tasks.ts';
import { registerTools, type HubServices } from './tools.ts';
import manifest from '../package.json' with { type: 'json' };

export interface Hub extends HubServices {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

export interface HubOptions {
  sql: Sql;
  sources: ReadonlyMap<string, SessionSource>;
  now?: () => number;
}

const SCOPE = 'mcp';
const HOUR_SECONDS = 60 * 60;

export function createHub({ sql, sources, now = Date.now }: HubOptions): Hub {
  const agents = new Agents(sql);
  const services: HubServices = {
    agents,
    tasks: new Tasks(sql, agents, now),
    sessions: new Sessions(agents, sources),
  };

  const authenticate = requireBearerAuth({
    requiredScopes: [SCOPE],
    verifier: {
      async verifyAccessToken(token) {
        const agent = agents.authenticate(token);
        if (!agent) throw new OAuthError(OAuthErrorCode.InvalidToken, 'This token is wrong or was revoked.');
        // The token is checked again on every request. The SDK only insists on an expiry being present.
        const expiresAt = Math.floor(Date.now() / 1000) + HOUR_SECONDS;
        return { token, clientId: agent.id, scopes: [SCOPE], expiresAt };
      },
    },
  });

  // A new server per request, bound to whoever the token belongs to.
  const mcp = createMcpHandler(({ authInfo }) => {
    if (!authInfo) throw new Error('request reached the MCP handler without authentication');
    const server = new McpServer({ name: 'ramal', version: manifest.version });
    registerTools(server, services, authInfo.clientId);
    return server;
  });

  return {
    ...services,
    async fetch(request) {
      const refused =
        hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
        originValidationResponse(request, localhostAllowedOrigins());
      if (refused) return refused;
      if (new URL(request.url).pathname !== '/mcp') return new Response('Not found', { status: 404 });
      const authInfo = await authenticate(request);
      if (authInfo instanceof Response) return authInfo;
      return mcp.fetch(request, { authInfo });
    },
    close: () => mcp.close(),
  };
}
