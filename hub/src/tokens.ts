import { createHash, randomBytes } from 'node:crypto';

/** Agents get `rml_`, connectors get `rmc_`, so a mixed-up token is easy to spot. */
export type TokenPrefix = 'rml' | 'rmc';

export const newToken = (prefix: TokenPrefix) => `${prefix}_${randomBytes(32).toString('base64url')}`;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
