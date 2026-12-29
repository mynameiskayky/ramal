import { createHash, randomBytes } from 'node:crypto';
import type { Row, Sql } from './db.ts';
import { HubError } from './errors.ts';

export const CAPABILITIES = ['receive_tasks', 'share_sessions'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface Agent {
  id: string;
  description: string;
  capabilities: Capability[];
}

const AGENT_ID = /^[a-z][a-z0-9-]{1,31}$/;
const COLUMNS = 'a.id, a.description, a.capabilities';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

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
  add(agent: Agent): string {
    if (!AGENT_ID.test(agent.id)) {
      throw new HubError(
        'invalid_input',
        'an agent id needs 2 to 32 lowercase letters, digits or hyphens, starting with a letter.',
      );
    }
    if (this.#exists(agent.id)) {
      throw new HubError('invalid_input', `agent "${agent.id}" already exists. Pick another id.`);
    }
    const token = `rml_${randomBytes(32).toString('base64url')}`;
    this.#sql.run(
      'INSERT INTO agents (id, description, capabilities, token_hash) VALUES (?, ?, ?, ?)',
      agent.id,
      agent.description,
      JSON.stringify(agent.capabilities),
      hash(token),
    );
    return token;
  }

  authenticate(token: string): Agent | null {
    const [row] = this.#sql.run(`SELECT ${COLUMNS} FROM agents a WHERE a.token_hash = ?`, hash(token));
    return row ? toAgent(row) : null;
  }

  revoke(id: string): void {
    this.#sql.run('UPDATE agents SET token_hash = NULL WHERE id = ?', id);
  }

  /** One direction only: `from` may now see and reach `to`. */
  allow(from: string, to: string): void {
    if (from === to) throw new HubError('invalid_input', 'an agent cannot be linked to itself.');
    for (const id of [from, to]) if (!this.#exists(id)) throw notFound(id);
    this.#sql.run('INSERT OR IGNORE INTO links (from_agent, to_agent) VALUES (?, ?)', from, to);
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
