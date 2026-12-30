import type { Row, Sql } from './db.ts';
import { HubError } from './errors.ts';
import { hashToken, newToken } from './tokens.ts';

export const CAPABILITIES = ['receive_tasks', 'share_sessions'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface Agent {
  id: string;
  description: string;
  capabilities: Capability[];
}

const COLUMNS = 'a.id, a.description, a.capabilities';

/** Agents and connectors share one id format. */
export function assertId(id: string): void {
  if (/^[a-z][a-z0-9-]{1,31}$/.test(id)) return;
  throw new HubError(
    'invalid_input',
    'an id needs 2 to 32 lowercase letters, digits or hyphens, starting with a letter.',
  );
}

function toAgent(row: Row): Agent {
  return {
    id: String(row.id),
    description: String(row.description),
    capabilities: JSON.parse(String(row.capabilities)) as Capability[],
  };
}

/** Who exists, who can prove it, and who may reach whom. */
export class Agents {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  /** Returns the token. Only its hash is stored, so this is the only time it can be read. */
  add(agent: Agent, connector: string | null = null): string {
    assertId(agent.id);
    if (this.#exists(agent.id)) {
      throw new HubError('invalid_input', `agent "${agent.id}" already exists. Pick another id.`);
    }
    this.#sql.run(
      'INSERT INTO agents (id, description, capabilities, connector_id) VALUES (?, ?, ?, ?)',
      agent.id,
      agent.description,
      JSON.stringify(agent.capabilities),
      connector,
    );
    return this.renew(agent.id);
  }

  /** Replaces the token. The old one, if any, stops working. */
  renew(id: string): string {
    if (!this.#exists(id)) throw notFound(id);
    const token = newToken('rml');
    this.#sql.run('UPDATE agents SET token_hash = ? WHERE id = ?', hashToken(token), id);
    return token;
  }

  authenticate(token: string): Agent | null {
    const [row] = this.#sql.run(`SELECT ${COLUMNS} FROM agents a WHERE a.token_hash = ?`, hashToken(token));
    return row ? toAgent(row) : null;
  }

  revoke(id: string): void {
    if (!this.#exists(id)) throw notFound(id);
    this.#sql.run('UPDATE agents SET token_hash = NULL WHERE id = ?', id);
  }

  /** One direction only: `from` may now see and reach `to`. */
  allow(from: string, to: string): void {
    if (from === to) throw new HubError('invalid_input', 'an agent cannot be linked to itself.');
    for (const id of [from, to]) if (!this.#exists(id)) throw notFound(id);
    this.#sql.run('INSERT OR IGNORE INTO links (from_agent, to_agent) VALUES (?, ?)', from, to);
  }

  /** Tasks of a trusted pair skip the approval. False when `from` cannot reach `to`. */
  setTrust(from: string, to: string, trusted: boolean): boolean {
    const query = 'UPDATE links SET trusted = ? WHERE from_agent = ? AND to_agent = ? RETURNING from_agent';
    return this.#sql.run(query, trusted ? 1 : 0, from, to).length > 0;
  }

  trusts(from: string, to: string): boolean {
    const query = 'SELECT 1 FROM links WHERE from_agent = ? AND to_agent = ? AND trusted = 1';
    return this.#sql.run(query, from, to).length > 0;
  }

  /** Returns false when there was nothing to take back. */
  deny(from: string, to: string): boolean {
    const query = 'DELETE FROM links WHERE from_agent = ? AND to_agent = ? RETURNING from_agent';
    return this.#sql.run(query, from, to).length > 0;
  }

  visibleTo(id: string): Agent[] {
    return this.#sql
      .run(
        `SELECT ${COLUMNS} FROM agents a JOIN links l ON l.to_agent = a.id WHERE l.from_agent = ? ORDER BY a.id`,
        id,
      )
      .map(toAgent);
  }

  requireVisible(from: string, to: string): Agent {
    const [row] = this.#sql.run(
      `SELECT ${COLUMNS} FROM agents a JOIN links l ON l.to_agent = a.id WHERE l.from_agent = ? AND a.id = ?`,
      from,
      to,
    );
    if (!row) throw notFound(to);
    return toAgent(row);
  }

  all(): Agent[] {
    return this.#sql.run(`SELECT ${COLUMNS} FROM agents a ORDER BY a.id`).map(toAgent);
  }

  /** The connector that serves this agent, if any. */
  connectorOf(id: string): string | null {
    const [row] = this.#sql.run('SELECT connector_id FROM agents WHERE id = ?', id);
    return (row?.connector_id as string | null | undefined) ?? null;
  }

  #exists(id: string): boolean {
    return this.#sql.run('SELECT 1 FROM agents WHERE id = ?', id).length > 0;
  }
}

/** Same words for "does not exist" and "you may not see it", so ids cannot be probed. */
function notFound(id: string): HubError {
  return new HubError(
    'agent_not_found',
    `there is no agent "${id}" that you can reach. Call ramal_list_agents to see who you can reach.`,
  );
}
