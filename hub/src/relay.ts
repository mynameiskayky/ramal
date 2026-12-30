import { randomUUID } from 'node:crypto';
import type { Bell } from './bell.ts';
import { sessionList, sessionPage, type AnswerError, type PollRequest } from './contract.ts';
import { HubError } from './errors.ts';
import type { ListInput, ReadInput, SessionList, SessionPage, SessionSource } from './sessions.ts';

export interface RelayTiming {
  /** How long an agent waits for a connector to answer. */
  answerMs: number;
  /** How long after its last call a connector still counts as connected. */
  onlineMs: number;
}

interface Waiting {
  connector: string;
  request: PollRequest;
  taken: boolean;
  settle: (outcome: { ok: unknown } | { error: AnswerError }) => void;
}

/** Carries questions from agents to connectors and the answers back. Nothing here is written to disk. */
export class Relay {
  readonly #bell: Bell;
  readonly #timing: RelayTiming;
  readonly #waiting = new Map<string, Waiting>();
  readonly #openPolls = new Map<string, number>();
  readonly #lastSeen = new Map<string, { at: number; hungUp: boolean }>();
  readonly #computer = new Map<string, string>();

  constructor(bell: Bell, timing: RelayTiming) {
    this.#bell = bell;
    this.#timing = timing;
  }

  /** One token on two computers would split sessions and tasks between them at random. */
  requireOneComputer(connector: string, instance: string): void {
    if (this.#isOnline(connector) && this.#computer.get(connector) !== instance) {
      throw new HubError(
        'already_connected',
        'another computer is connected with this token. Create a connector for each computer.',
      );
    }
    this.#computer.set(connector, instance);
  }

  /** Runs one poll and keeps the connector marked as connected while it lasts. */
  async connected<T>(connector: string, signal: AbortSignal, poll: () => Promise<T>): Promise<T> {
    this.#openPolls.set(connector, (this.#openPolls.get(connector) ?? 0) + 1);
    try {
      return await poll();
    } finally {
      this.#openPolls.set(connector, this.#openPolls.get(connector)! - 1);
      // A poll cut from the other side means the connector stopped, so nobody has to wait for it.
      this.#lastSeen.set(connector, { at: performance.now(), hungUp: signal.aborted });
    }
  }

  /** The questions no poll has taken yet. */
  take(connector: string): PollRequest[] {
    const mine = [...this.#waiting.values()].filter((item) => item.connector === connector && !item.taken);
    for (const item of mine) item.taken = true;
    return mine.map((item) => item.request);
  }

  /** False when nobody is waiting for this answer any more. */
  answer(connector: string, requestId: string, outcome: { ok: unknown } | { error: AnswerError }): boolean {
    const item = this.#waiting.get(requestId);
    if (!item || item.connector !== connector) return false;
    item.settle(outcome);
    return true;
  }

  source(connector: string, agent: string): SessionSource {
    const ask = async (kind: PollRequest['kind'], from: string, { ...input }: ListInput | ReadInput) => {
      const defined = Object.entries(input).filter(([, value]) => value !== undefined);
      return this.#ask(connector, {
        request_id: randomUUID(),
        kind,
        agent_id: agent,
        from,
        input: Object.fromEntries(defined) as PollRequest['input'],
      });
    };
    return {
      list: async (input, viewer): Promise<SessionList> => sessionList.parse(await ask('list_sessions', viewer, input)),
      read: async (input, viewer): Promise<SessionPage> => sessionPage.parse(await ask('read_session', viewer, input)),
    };
  }

  async #ask(connector: string, request: PollRequest): Promise<unknown> {
    this.#requireOnline(connector, request.agent_id);
    const { promise, resolve } = Promise.withResolvers<{ ok: unknown } | { error: AnswerError | 'timeout' }>();
    const timer = setTimeout(() => resolve({ error: 'timeout' }), this.#timing.answerMs);
    this.#waiting.set(request.request_id, { connector, request, taken: false, settle: resolve });
    this.#bell.ring();
    try {
      const outcome = await promise;
      if ('ok' in outcome) return outcome.ok;
      throw toError(outcome.error, request);
    } finally {
      clearTimeout(timer);
      this.#waiting.delete(request.request_id);
    }
  }

  #isOnline(connector: string): boolean {
    if (this.#openPolls.get(connector)) return true;
    const seen = this.#lastSeen.get(connector);
    return seen !== undefined && !seen.hungUp && performance.now() - seen.at < this.#timing.onlineMs;
  }

  #requireOnline(connector: string, agent: string): void {
    if (this.#isOnline(connector)) return;
    const seen = this.#lastSeen.get(connector);
    const ago = seen ? performance.now() - seen.at : Infinity;
    const minutes = Math.floor(ago / 60_000);
    const when = !seen
      ? 'has not connected since this hub started'
      : minutes < 1
        ? 'disconnected less than a minute ago'
        : `was last connected ${minutes} min ago`;
    throw new HubError(
      'agent_offline',
      `the computer of "${agent}" ${when}, so its sessions cannot be read now. Tell your user. A task sent with ramal_send_task waits until it is back.`,
    );
  }
}

function toError(error: AnswerError | 'timeout', { agent_id, input }: PollRequest): Error {
  switch (error) {
    case 'timeout':
      return new HubError(
        'agent_offline',
        `the computer of "${agent_id}" did not answer in time. Nothing was changed, so you can try once more. If it fails again, tell your user.`,
      );
    case 'agent_offline':
      return new HubError(
        'agent_offline',
        `the computer of "${agent_id}" is connected, but the agent program on it did not answer. Tell your user to run "ramal doctor" there.`,
      );
    case 'session_not_found':
      return new HubError(
        'session_not_found',
        `there is no session "${input.session_id}" shared with you. Call ramal_list_sessions to see the ones that are.`,
      );
    case 'invalid_cursor':
      return new HubError(
        'invalid_cursor',
        'this cursor is not valid here. Use next_cursor from the previous page, or leave it out to start again.',
      );
    case 'internal_error':
      return new Error('the connector reported an internal error');
  }
}
