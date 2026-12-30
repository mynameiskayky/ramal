import { randomBytes, randomInt } from 'node:crypto';
import type { Sql } from './db.ts';
import { hashToken } from './tokens.ts';

const CODE_MS = 10 * 60 * 1000;
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

/** No 0, 1, I or O, which are easy to mistake for one another. */
const LETTERS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * The person who approves. Never an agent: no agent or connector token works here, and no tool leads here.
 * Whoever can run the admin command gets a code, uses it once in a browser, and stays signed in there.
 */
export class Owner {
  readonly #sql: Sql;
  readonly #now: () => number;

  constructor(sql: Sql, now: () => number = Date.now) {
    this.#sql = sql;
    this.#now = now;
  }

  /** A new code replaces the one before it. */
  newCode(): string {
    const letters = Array.from({ length: 12 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    this.#sql.transaction(() => {
      this.#sql.run("DELETE FROM owner_secrets WHERE kind = 'code'");
      this.#store('code', letters, CODE_MS);
    });
    return letters.replace(/(.{4})(?=.)/g, '$1-');
  }

  /** Trades a code for a session. The code works once. Null when it is wrong or old. */
  signIn(code: string): string | null {
    const letters = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return this.#sql.transaction(() => {
      this.#sql.run('DELETE FROM owner_secrets WHERE expires_at <= ?', this.#now());
      const used = this.#sql.run(
        "DELETE FROM owner_secrets WHERE kind = 'code' AND hash = ? RETURNING hash",
        hashToken(letters),
      );
      if (!used.length) return null;
      const session = randomBytes(32).toString('base64url');
      this.#store('session', session, SESSION_MS);
      return session;
    });
  }

  isSignedIn(session: string): boolean {
    return (
      this.#sql.run(
        "SELECT 1 FROM owner_secrets WHERE kind = 'session' AND hash = ? AND expires_at > ?",
        hashToken(session),
        this.#now(),
      ).length > 0
    );
  }

  signOut(session: string): void {
    this.#sql.run("DELETE FROM owner_secrets WHERE kind = 'session' AND hash = ?", hashToken(session));
  }

  #store(kind: 'code' | 'session', secret: string, ms: number): void {
    this.#sql.run(
      'INSERT INTO owner_secrets (hash, kind, expires_at) VALUES (?, ?, ?)',
      hashToken(secret),
      kind,
      this.#now() + ms,
    );
  }
}
