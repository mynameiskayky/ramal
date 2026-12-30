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
import { Bell } from './bell.ts';
import { Commands } from './commands.ts';
import { createConnectorApi } from './connector-api.ts';
import { Connectors } from './connectors.ts';
import type { Sql } from './db.ts';
import { Owner } from './owner.ts';
import { createPage } from './page.ts';
import { Relay, type RelayTiming } from './relay.ts';
import { Sessions, type SessionSource } from './sessions.ts';
import { Tasks } from './tasks.ts';
import { registerTools, type HubServices } from './tools.ts';
import manifest from '../package.json' with { type: 'json' };

export interface Hub extends HubServices {
  connectors: Connectors;
  owner: Owner;
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

export interface HubOptions {
  sql: Sql;
  /** Sessions held by the hub itself, for the demo. Every other agent is reached through its connector. */
  sources?: ReadonlyMap<string, SessionSource>;
  now?: () => number;
  timing?: Partial<Timing>;
}

interface Timing extends RelayTiming {
  /** How long a call from a connector stays open when there is nothing for it. */
  pollMs: number;
}

const TIMING: Timing = { pollMs: 25_000, answerMs: 10_000, onlineMs: 30_000 };

const SCOPE = 'mcp';
const HOUR_SECONDS = 60 * 60;
const SWEEP_MS = 30_000;

export function createHub({ sql, sources, now = Date.now, timing }: HubOptions): Hub {
  const { pollMs, ...relayTiming } = { ...TIMING, ...timing };
  const bell = new Bell();
  const agents = new Agents(sql);
  const connectors = new Connectors(sql);
  const relay = new Relay(bell, relayTiming);
  const owner = new Owner(sql, now);
  const commands = new Commands(now, () => bell.ring());
  const sourceOf = (agent: string) => {
    const connector = agents.connectorOf(agent);
    return sources?.get(agent) ?? (connector === null ? undefined : relay.source(connector, agent));
  };
  const services: HubServices = {
    agents,
    tasks: new Tasks(sql, agents, now, () => bell.ring()),
    sessions: new Sessions(agents, sourceOf),
  };

  const connectorApi = createConnectorApi({ agents, connectors, tasks: services.tasks, relay, commands, bell, pollMs });
  const page = createPage({ owner, tasks: services.tasks, commands });

  const sweep = () => {
    try {
      commands.sweep();
      services.tasks.sweep();
    } catch (error) {
      // Such as a database locked for too long. The next round tries again.
      console.error(`[ramal] could not end or delete old tasks: ${error instanceof Error ? error.constructor.name : typeof error}`);
    }
  };
  sweep();
  const sweeping = setInterval(sweep, SWEEP_MS).unref();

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
    registerTools(server, services, authInfo.clientId, String(authInfo.extra?.page));
    return server;
  });

  return {
    ...services,
    connectors,
    owner,
    async fetch(request) {
      const refused =
        hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
        originValidationResponse(request, localhostAllowedOrigins());
      if (refused) return refused;
      const answer = (await page(request)) ?? (await connectorApi(request));
      if (answer) return answer;
      if (new URL(request.url).pathname !== '/mcp') return new Response('Not found', { status: 404 });
      const authInfo = await authenticate(request);
      if (authInfo instanceof Response) return authInfo;
      return mcp.fetch(request, { authInfo: { ...authInfo, extra: { page: new URL('/', request.url).href } } });
    },
    async close() {
      clearInterval(sweeping);
      bell.close();
      await mcp.close();
    },
  };
}
