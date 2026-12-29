import { assertId } from './agents.ts';
import type { Sql } from './db.ts';
import { HubError } from './errors.ts';
import { hashToken, newToken } from './tokens.ts';

/** Credentials of the connectors. A connector only acts for the agents assigned to it. */
export class Connectors {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  add(id: string): string {
    assertId(id);
    if (this.exists(id)) throw new HubError('invalid_input', `connector "${id}" already exists. Pick another id.`);
    this.#sql.run('INSERT INTO connectors (id) VALUES (?)', id);
    return this.renew(id);
  }

  renew(id: string): string {
    this.#require(id);
    const token = newToken('rmc');
    this.#sql.run('UPDATE connectors SET token_hash = ? WHERE id = ?', hashToken(token), id);
    return token;
  }

  revoke(id: string): void {
    this.#require(id);
    this.#sql.run('UPDATE connectors SET token_hash = NULL WHERE id = ?', id);
  }

  authenticate(token: string): string | null {
    const [row] = this.#sql.run('SELECT id FROM connectors WHERE token_hash = ?', hashToken(token));
    return row ? String(row.id) : null;
  }

  exists(id: string): boolean {
    return this.#sql.run('SELECT 1 FROM connectors WHERE id = ?', id).length > 0;
  }

  all(): string[] {
    return this.#sql.run('SELECT id FROM connectors ORDER BY id').map((row) => String(row.id));
  }

  agentsOf(id: string): string[] {
    return this.#sql.run('SELECT id FROM agents WHERE connector_id = ? ORDER BY id', id).map((row) => String(row.id));
  }

  #require(id: string): void {
    if (!this.exists(id)) throw new HubError('invalid_input', `there is no connector "${id}".`);
  }
}
