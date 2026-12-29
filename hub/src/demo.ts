import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { openSqlite } from './db.ts';
import { createHub, type Hub } from './server.ts';
import { FixtureSource, type FixtureSession } from './sessions.ts';
import devSessions from '../../contracts/sessions/dev.json' with { type: 'json' };
import reviewerSessions from '../../contracts/sessions/reviewer.json' with { type: 'json' };

const DEFAULT_PORT = 8787;

export interface DemoHub {
  hub: Hub;
  url: string;
  tokens: { dev: string; reviewer: string };
  close(): Promise<void>;
}

/** A hub in memory with two fake agents, `dev` and `reviewer`, and invented sessions. */
export async function startDemoHub(port: number): Promise<DemoHub> {
  const hub = createHub({
    sql: openSqlite(':memory:'),
    sources: new Map([
      ['dev', new FixtureSource(devSessions as FixtureSession[])],
      ['reviewer', new FixtureSource(reviewerSessions as FixtureSession[])],
    ]),
  });
  const add = (id: string, description: string) =>
    hub.agents.add({ id, description, capabilities: ['receive_tasks', 'share_sessions'] });
  const tokens = {
    dev: add('dev', 'Writes code for the Acme Notes app'),
    reviewer: add('reviewer', 'Investigates bugs and reviews code for the Acme Notes app'),
  };
  hub.agents.allow('dev', 'reviewer');
  hub.agents.allow('reviewer', 'dev');

  const server = createServer(toNodeHandler({ fetch: hub.fetch }));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    hub,
    tokens,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    async close() {
      await hub.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Connects a real MCP client over HTTP and returns a function that calls one tool. */
async function connect(url: string, name: string, token: string) {
  const client = new Client({ name, version: '0.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    if (result.isError) throw new Error(`${tool} failed: ${JSON.stringify(result.content)}`);
    return result.structuredContent as any;
  };
  return { call, close: () => client.close() };
}

/** The whole story: read a session, send a task, get the result, and once more the other way. */
export async function playExchange({ url, tokens }: DemoHub, say: (line: string) => void): Promise<void> {
  const [dev, reviewer] = await Promise.all([
    connect(url, 'dev', tokens.dev),
    connect(url, 'reviewer', tokens.reviewer),
  ]);

  const { sessions } = await dev.call('ramal_list_sessions', { agent_id: 'reviewer', query: 'login' });
  const page = await dev.call('ramal_read_session', { agent_id: 'reviewer', session_id: sessions[0].id, limit: 2 });
  say(`dev read reviewer's session "${page.session.title}"`);
  say(`    ${page.messages.at(-1).text}`);

  const request = 'Please review the login fix (ACME-482). Look at the lock when its tab is closed during a renewal.';
  const { task_id } = await dev.call('ramal_send_task', { to: 'reviewer', text: request });
  say('dev sent a task to reviewer');
  say(`    ${request}`);

  const inbox = await reviewer.call('ramal_check_inbox');
  say(`reviewer found ${inbox.to_do.length} task in the inbox and accepted it`);
  await reviewer.call('ramal_update_task', { task_id, action: 'accept' });
  const verdict = 'Approved. The next tab takes the lock and renews. Only the flag is missing.';
  await reviewer.call('ramal_update_task', { task_id, action: 'done', text: verdict });
  say('reviewer finished the task');
  say(`dev got the result: ${(await dev.call('ramal_get_task', { task_id })).result}`);

  const back = await reviewer.call('ramal_send_task', {
    to: 'dev',
    text: 'Create the flag renew-on-401 in production, turned off.',
    reply_to: task_id,
  });
  say('reviewer sent a task back to dev, in the same conversation');
  await dev.call('ramal_update_task', { task_id: back.task_id, action: 'accept' });
  await dev.call('ramal_update_task', { task_id: back.task_id, action: 'done', text: 'Flag created, turned off.' });
  say('dev finished the task');
  say(`reviewer got the result: ${(await reviewer.call('ramal_get_task', { task_id: back.task_id })).result}`);

  await Promise.all([dev.close(), reviewer.close()]);
}

function inspectorHelp({ url, tokens }: DemoHub): string {
  const inspect = (token: string, rest: string) =>
    `npx @modelcontextprotocol/inspector@2.21.0 --cli ${url} --header "Authorization: Bearer ${token}" ${rest}`;
  return `
The hub is still running at ${url}. Press Ctrl+C to stop it.
These tokens are random and stop working when it stops:

  dev       ${tokens.dev}
  reviewer  ${tokens.reviewer}

Try it as dev:

  ${inspect(tokens.dev, '--method tools/list')}

  ${inspect(tokens.dev, '--method tools/call --tool-name ramal_list_agents')}
`;
}

export function busyPortMessage(port: number): string {
  const other = port < 65_535 ? port + 1 : port - 1;
  return `Port ${port} is in use. Run with another one: PORT=${other} npm run demo`;
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error('PORT must be a number from 0 to 65535. Example: PORT=8788 npm run demo');
    process.exitCode = 1;
    return;
  }
  let demo: DemoHub;
  try {
    demo = await startDemoHub(port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    console.error(busyPortMessage(port));
    process.exitCode = 1;
    return;
  }
  await playExchange(demo, (line) => console.log(line));
  if (process.argv.includes('--once')) {
    await demo.close();
    return;
  }
  console.log(inspectorHelp(demo));
  process.once('SIGINT', () => void demo.close());
}

if (import.meta.main) await main();
