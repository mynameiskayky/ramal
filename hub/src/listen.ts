import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { Hub } from './server.ts';

const DEFAULT_PORT = 8787;

export interface Listening {
  url: string;
  close(): Promise<void>;
}

/** Serves a hub on this computer only. */
export async function listen(hub: Hub, port: number): Promise<Listening> {
  const server = createServer(toNodeHandler({ fetch: hub.fetch }));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      await hub.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

export function busyPortMessage(port: number, script: string): string {
  const other = port < 65_535 ? port + 1 : port - 1;
  return `Port ${port} is in use. Run with another one: PORT=${other} npm ${script}`;
}

/** Starts on PORT, or explains in one line why it cannot. */
export async function onPort<T>(script: string, start: (port: number) => Promise<T>): Promise<T | undefined> {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error(`PORT must be a number from 0 to 65535. Example: PORT=8788 npm ${script}`);
  } else {
    try {
      return await start(port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      console.error(busyPortMessage(port, script));
    }
  }
  process.exitCode = 1;
  return undefined;
}
