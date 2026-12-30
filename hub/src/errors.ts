export type ErrorCode =
  | 'agent_not_found'
  | 'agent_offline'
  | 'already_connected'
  | 'not_supported'
  | 'session_not_found'
  | 'task_not_found'
  | 'not_your_task'
  | 'invalid_transition'
  | 'invalid_input'
  | 'idempotency_conflict'
  | 'hop_limit'
  | 'rate_limited'
  | 'invalid_cursor';

/** An expected failure. The message is safe to show to an agent: what happened, then what to do. */
export class HubError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'HubError';
    this.code = code;
  }
}
