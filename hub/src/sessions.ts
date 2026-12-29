import type { Agents } from './agents.ts';
import { HubError } from './errors.ts';

export interface SessionSummary {
  id: string;
  title: string;
  started_at: string;
  last_active_at: string;
  message_count: number;
}

export interface SessionMessage {
  role: 'user' | 'assistant' | 'tool';
  text: string;
  at: string;
  truncated?: true;
}

export interface ListInput {
  query?: string | undefined;
  after?: string | undefined;
  before?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

export interface ReadInput {
  session_id: string;
  limit: number;
  cursor?: string | undefined;
}

export interface SessionList {
  sessions: SessionSummary[];
  next_cursor: string | null;
}

export interface SessionPage {
  session: SessionSummary;
  messages: SessionMessage[];
  next_cursor: string | null;
}

/** Where one agent's sessions come from. The source decides what is shared; the hub keeps no copy. */
export interface SessionSource {
  list(input: ListInput, viewer: string): Promise<SessionList>;
  read(input: ReadInput, viewer: string): Promise<SessionPage>;
}

export interface FixtureSession extends Omit<SessionSummary, 'message_count'> {
  shared: boolean;
  messages: SessionMessage[];
}

export const MAX_PAGE_CHARS = 40_000;

/** Permission check in front of every source. */
export class Sessions {
  readonly #agents: Agents;
  readonly #sourceOf: (agent: string) => SessionSource | undefined;

  constructor(agents: Agents, sourceOf: (agent: string) => SessionSource | undefined) {
    this.#agents = agents;
    this.#sourceOf = sourceOf;
  }

  async list(viewer: string, agent: string, input: ListInput): Promise<SessionList> {
    return this.#source(viewer, agent).list(input, viewer);
  }

  async read(viewer: string, agent: string, input: ReadInput): Promise<SessionPage> {
    return this.#source(viewer, agent).read(input, viewer);
  }

  #source(viewer: string, agent: string): SessionSource {
    const { capabilities } = this.#agents.requireVisible(viewer, agent);
    const source = this.#sourceOf(agent);
    if (!source || !capabilities.includes('share_sessions')) {
      throw new HubError(
        'not_supported',
        `"${agent}" does not share sessions. Call ramal_list_agents to find one that does.`,
      );
    }
    return source;
  }
}

/** Invented sessions held in memory, for tests and the demo. */
export class FixtureSource implements SessionSource {
  readonly #sessions: FixtureSession[];

  constructor(sessions: FixtureSession[]) {
    this.#sessions = sessions
      .filter((session) => session.shared)
      .sort((a, b) => Date.parse(b.last_active_at) - Date.parse(a.last_active_at));
  }

  async list({ query, after, before, limit, cursor }: ListInput): Promise<SessionList> {
    const start = cursor === undefined ? 0 : parseCursor(cursor, Number.MAX_SAFE_INTEGER);
    const matches = this.#sessions.filter((session) => {
      const at = Date.parse(session.last_active_at);
      return (
        (query === undefined || session.title.toLowerCase().includes(query.toLowerCase())) &&
        (after === undefined || at >= Date.parse(after)) &&
        (before === undefined || at < Date.parse(before))
      );
    });
    const end = start + limit;
    return {
      sessions: matches.slice(start, end).map(summarize),
      next_cursor: end < matches.length ? String(end) : null,
    };
  }

  async read({ session_id, limit, cursor }: ReadInput): Promise<SessionPage> {
    const session = this.#sessions.find(({ id }) => id === session_id);
    if (!session) {
      throw new HubError(
        'session_not_found',
        `there is no session "${session_id}" shared with you. Call ramal_list_sessions to see the ones that are.`,
      );
    }
    const { messages } = session;
    const end = cursor === undefined ? messages.length : parseCursor(cursor, messages.length);
    const page = lastPage(messages.slice(0, end), limit);
    const start = end - page.length;
    return {
      session: summarize(session),
      messages: page,
      next_cursor: start > 0 ? String(start) : null,
    };
  }
}

/** The newest messages that fit, in conversation order. Always at least one, cut if it is too big alone. */
function lastPage(messages: SessionMessage[], limit: number): SessionMessage[] {
  const page: SessionMessage[] = [];
  let chars = 0;
  for (const message of messages.toReversed()) {
    if (page.length === limit) break;
    if (chars + message.text.length > MAX_PAGE_CHARS) {
      if (page.length === 0) page.push({ ...message, text: cut(message.text, MAX_PAGE_CHARS), truncated: true });
      break;
    }
    chars += message.text.length;
    page.push(message);
  }
  return page.reverse();
}

/** Cutting can split an emoji in half; toWellFormed keeps the text valid. */
export function cut(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).toWellFormed();
}

function parseCursor(cursor: string, max: number): number {
  const value = /^[1-9]\d{0,14}$/.test(cursor) ? Number(cursor) : NaN;
  if (!(value <= max)) {
    throw new HubError(
      'invalid_cursor',
      'this cursor is not valid here. Use next_cursor from the previous page, or leave it out to start again.',
    );
  }
  return value;
}

function summarize(session: FixtureSession): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    started_at: session.started_at,
    last_active_at: session.last_active_at,
    message_count: session.messages.length,
  };
}
