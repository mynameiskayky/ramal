import type * as z from 'zod/v4';
import type { Agents } from './agents.ts';
import type { Bell } from './bell.ts';
import type { Commands } from './commands.ts';
import type { Connectors } from './connectors.ts';
import { CONTRACT, requests, responses } from './contract.ts';
import { HubError } from './errors.ts';
import type { Relay } from './relay.ts';
import type { Task, Tasks } from './tasks.ts';

const MAX_BODY_BYTES = 1024 * 1024;

interface ApiServices {
  agents: Agents;
  connectors: Connectors;
  tasks: Tasks;
  relay: Relay;
  commands: Commands;
  bell: Bell;
  /** How long a call with nothing to say stays open. */
  pollMs: number;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The hub's side for connectors (`/connector/*`) and for the hook that wakes an agent (`/wait`).
 * It is not MCP: these callers are programs, not models. Returns null for any other path.
 */
export function createConnectorApi(services: ApiServices) {
  const { agents, connectors, tasks, relay, commands, bell, pollMs } = services;

  const asConnector = (token: string) => connectors.authenticate(token);
  const asAgent = (token: string) => agents.authenticate(token)?.id ?? null;

  function route<Name extends keyof typeof requests>(
    name: Name,
    authenticate: (token: string) => string | null,
    run: (
      caller: string,
      body: z.output<(typeof requests)[Name]>,
      call: { signal: AbortSignal; requireAccess: () => void },
    ) => z.input<(typeof responses)[Name]> | Promise<z.input<(typeof responses)[Name]>>,
  ) {
    return async (request: Request): Promise<Response> => {
      const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      const caller = token === undefined ? null : authenticate(token);
      // A call can stay open for a while, so it asks again before it hands anything over.
      const requireAccess = () => {
        if (token === undefined || caller === null || authenticate(token) !== caller) {
          throw new HttpError(401, 'unauthorized', 'This token is wrong or was revoked.');
        }
      };
      requireAccess();
      if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
      const body = await readJson(request);
      requireContract(body);
      const parsed = requests[name].safeParse(body);
      if (!parsed.success) throw new HttpError(400, 'invalid_request', `This is not a valid "${name}" call.`);
      const answer = await run(caller!, parsed.data as z.output<(typeof requests)[Name]>, {
        signal: request.signal,
        requireAccess,
      });
      return Response.json(responses[name].parse(answer));
    };
  }

  const routes = new Map([
    [
      '/connector/hello',
      route('hello', asConnector, (connector_id) => ({
        contract: CONTRACT,
        connector_id,
        agents: connectors.agentsOf(connector_id),
      })),
    ],
    [
      '/connector/poll',
      route('poll', asConnector, async (connector, { instance, busy, room }, { signal, requireAccess }) => {
        relay.requireOneComputer(connector, instance);
        const look = () => {
          requireAccess();
          const found = {
            requests: relay.take(connector),
            tasks: tasks.forConnector(connector, instance, busy, room).map(toJob),
          };
          return found.requests.length + found.tasks.length > 0 ? found : undefined;
        };
        const found = await relay.connected(connector, signal, () => bell.until(look, pollMs, signal));
        return found ?? { requests: [], tasks: [] };
      }),
    ],
    [
      '/connector/answer',
      route('answer', asConnector, (connector, body) => ({
        accepted: relay.answer(connector, body.request_id, 'error' in body ? { error: body.error } : { ok: body.ok }),
      })),
    ],
    [
      '/connector/task',
      route('task', asConnector, (connector, { instance, task_id, action, text }) => {
        const { id, status } = tasks.updateAsConnector(connector, instance, task_id, { action, text });
        return { task_id: id, status: status as 'in_progress' | 'done' | 'failed' };
      }),
    ],
    [
      '/connector/approval',
      route('approval', asConnector, async (connector, body, { signal, requireAccess }) => {
        const task = tasks.heldBy(connector, body.instance, body.task_id);
        const question = commands.open(task, body);
        const look = () => {
          requireAccess();
          tasks.heldBy(connector, body.instance, body.task_id);
          return question.choice ?? undefined;
        };
        const choice = await commands.asking(question, signal, () => bell.until(look, pollMs, signal));
        return { choice: choice ?? null };
      }),
    ],
    [
      '/wait',
      route('wait', asAgent, async (agent, _, { signal, requireAccess }) => {
        const look = () => {
          requireAccess();
          return tasks.takeNews(agent);
        };
        const news = await bell.until(look, pollMs, signal);
        return news ?? { to_do: 0, results: 0 };
      }),
    ],
  ]);

  return async (request: Request): Promise<Response | null> => {
    const handle = routes.get(new URL(request.url).pathname);
    if (!handle) return null;
    try {
      return await handle(request);
    } catch (error) {
      if (error instanceof HttpError) return failure(error.status, error.code, error.message);
      if (error instanceof HubError) return failure(409, error.code, error.message);
      console.error(`[ramal] connector call failed: ${error instanceof Error ? error.constructor.name : typeof error}`);
      return failure(500, 'internal_error', 'Something broke inside the hub.');
    }
  };
}

const failure = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

const toJob = (task: Task) => ({
  task_id: task.id,
  agent_id: task.to,
  from: task.from,
  text: task.text,
  status: task.status as 'pending' | 'in_progress',
  accepted_at: task.accepted_at === null ? null : new Date(task.accepted_at).toISOString(),
  approved: task.approved_by === 'owner',
});

/** Says which side is old, so nobody has to guess what a schema error means. */
function requireContract(body: unknown): void {
  const theirs = (body as { contract?: unknown } | null)?.contract;
  if (theirs === CONTRACT) return;
  if (typeof theirs !== 'number') throw new HttpError(400, 'invalid_request', 'The call must say its contract number.');
  const old = theirs < CONTRACT ? 'connector' : 'hub';
  throw new HttpError(
    426,
    `update_${old}`,
    `The connector speaks contract ${theirs} and this hub speaks ${CONTRACT}. Update the ${old}.`,
  );
}

async function readJson(request: Request): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'The call is bigger than 1 MB.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_request', 'The body must be JSON.');
  }
}
