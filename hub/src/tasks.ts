import { randomUUID } from 'node:crypto';
import type { Agents } from './agents.ts';
import type { Row, Sql } from './db.ts';
import { HubError } from './errors.ts';

export const TASK_STATUSES = ['pending', 'in_progress', 'done', 'failed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface Task {
  id: string;
  from: string;
  to: string;
  text: string;
  status: TaskStatus;
  result: string | null;
  reply_to: string | null;
  conversation_id: string;
  hop: number;
  created_at: number;
  updated_at: number;
}

export interface SendInput {
  to: string;
  text: string;
  idempotency_key?: string | undefined;
  reply_to?: string | undefined;
}

export interface Inbox {
  to_do: Task[];
  more_to_do: boolean;
  results: Task[];
  more_results: boolean;
}

export interface UpdateInput {
  action: 'accept' | 'done' | 'fail';
  text?: string | undefined;
}

const MAX_TASKS_PER_CONVERSATION = 6;
const RESULTS_WINDOW_MS = 24 * 60 * 60 * 1000;

function toTask(row: Row): Task {
  return {
    id: String(row.id),
    from: String(row.from_agent),
    to: String(row.to_agent),
    text: String(row.text),
    status: row.status as TaskStatus,
    result: row.result as string | null,
    reply_to: row.reply_to as string | null,
    conversation_id: String(row.conversation_id),
    hop: Number(row.hop),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

/** Tasks between two agents: send once, accept once, finish once. */
export class Tasks {
  readonly #sql: Sql;
  readonly #agents: Agents;
  readonly #now: () => number;

  constructor(sql: Sql, agents: Agents, now: () => number = Date.now) {
    this.#sql = sql;
    this.#agents = agents;
    this.#now = now;
  }

  send(from: string, request: SendInput): { task: Task; duplicate: boolean } {
    // SQLite stores half an emoji as another character, which would make a retry look different.
    const input = { ...request, text: request.text.toWellFormed() };
    const receiver = this.#agents.requireVisible(from, input.to);
    if (!receiver.capabilities.includes('receive_tasks')) {
      throw new HubError(
        'not_supported',
        `"${input.to}" does not receive tasks. Call ramal_list_agents to find one that does.`,
      );
    }
    return this.#sql.transaction(() => {
      const known = this.#findByKey(from, input) ?? this.#findOpenCopy(from, input);
      const task = known ?? this.#insert(from, input);
      if (input.idempotency_key !== undefined) {
        this.#sql.run(
          'INSERT OR IGNORE INTO task_keys (from_agent, key, task_id) VALUES (?, ?, ?)',
          from,
          input.idempotency_key,
          task.id,
        );
      }
      return { task, duplicate: known !== undefined };
    });
  }

  get(viewer: string, id: string): Task {
    const task = this.#find(id);
    if (!task || (task.from !== viewer && task.to !== viewer)) throw notFound(id);
    return task;
  }

  inbox(agent: string, limit: number): Inbox {
    const to_do = this.#sql.run(
      `SELECT * FROM tasks WHERE to_agent = ? AND status IN ('pending', 'in_progress')
       ORDER BY created_at, rowid LIMIT ?`,
      agent,
      limit + 1,
    );
    const results = this.#sql.run(
      `SELECT * FROM tasks WHERE from_agent = ? AND status IN ('done', 'failed') AND updated_at >= ?
       ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      agent,
      this.#now() - RESULTS_WINDOW_MS,
      limit + 1,
    );
    return {
      to_do: to_do.slice(0, limit).map(toTask),
      more_to_do: to_do.length > limit,
      results: results.slice(0, limit).map(toTask),
      more_results: results.length > limit,
    };
  }

  update(agent: string, id: string, input: UpdateInput): Task {
    const task = this.get(agent, id);
    if (task.to !== agent) {
      throw new HubError('not_your_task', `you sent task "${id}", so only "${task.to}" can change it.`);
    }
    const accepting = input.action === 'accept';
    const text = input.text?.trim() ? input.text : null;
    if (!accepting && text === null) {
      throw new HubError(
        'invalid_input',
        `"${input.action}" needs a text. Send the result, or the reason it failed.`,
      );
    }
    // The status check lives in the UPDATE itself, so two sessions can never both win.
    const [row] = this.#sql.run(
      'UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status = ? RETURNING *',
      accepting ? 'in_progress' : input.action === 'done' ? 'done' : 'failed',
      accepting ? null : text,
      this.#now(),
      id,
      accepting ? 'pending' : 'in_progress',
    );
    if (!row) throw invalidTransition(this.get(agent, id), input.action);
    return toTask(row);
  }

  #find(id: string): Task | undefined {
    const [row] = this.#sql.run('SELECT * FROM tasks WHERE id = ?', id);
    return row && toTask(row);
  }

  #findByKey(from: string, input: SendInput): Task | undefined {
    if (input.idempotency_key === undefined) return undefined;
    const [row] = this.#sql.run(
      'SELECT t.* FROM task_keys k JOIN tasks t ON t.id = k.task_id WHERE k.from_agent = ? AND k.key = ?',
      from,
      input.idempotency_key,
    );
    if (!row) return undefined;
    const task = toTask(row);
    const same =
      task.to === input.to && task.text === input.text && task.reply_to === (input.reply_to ?? null);
    if (!same) {
      throw new HubError(
        'idempotency_conflict',
        'this idempotency_key was already used for a different task. Nothing was sent. Use a new key.',
      );
    }
    return task;
  }

  /** A model that retries often invents a new key, so an identical open task counts as the same one. */
  #findOpenCopy(from: string, input: SendInput): Task | undefined {
    const [row] = this.#sql.run(
      `SELECT * FROM tasks WHERE from_agent = ? AND to_agent = ? AND text = ? AND reply_to IS ?
       AND status IN ('pending', 'in_progress') LIMIT 1`,
      from,
      input.to,
      input.text,
      input.reply_to ?? null,
    );
    return row && toTask(row);
  }

  #insert(from: string, input: SendInput): Task {
    const id = randomUUID();
    const { conversation, hop } = this.#place(from, input, id);
    const now = this.#now();
    const [row] = this.#sql.run(
      `INSERT INTO tasks (id, from_agent, to_agent, text, status, reply_to, conversation_id, hop, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?) RETURNING *`,
      id,
      from,
      input.to,
      input.text,
      input.reply_to ?? null,
      conversation,
      hop,
      now,
      now,
    );
    return toTask(row!);
  }

  /** A task without reply_to opens a conversation; with it, it joins one, up to the limit. */
  #place(from: string, input: SendInput, id: string): { conversation: string; hop: number } {
    if (input.reply_to === undefined) return { conversation: id, hop: 1 };
    const parent = this.get(from, input.reply_to);
    if (parent.from !== input.to && parent.to !== input.to) throw notFound(input.reply_to);
    const [row] = this.#sql.run(
      'SELECT COUNT(*) AS total FROM tasks WHERE conversation_id = ?',
      parent.conversation_id,
    );
    const hop = Number(row!.total) + 1;
    if (hop > MAX_TASKS_PER_CONVERSATION) {
      throw new HubError(
        'hop_limit',
        `this conversation already has ${MAX_TASKS_PER_CONVERSATION} tasks. Nothing was sent. Stop and tell your user where it stands.`,
      );
    }
    return { conversation: parent.conversation_id, hop };
  }
}

/** Same words for "does not exist" and "not yours to see", so ids cannot be probed. */
function notFound(id: string): HubError {
  return new HubError(
    'task_not_found',
    `there is no task "${id}" that you sent or received. Call ramal_check_inbox to see your tasks.`,
  );
}

function invalidTransition(task: Task, action: UpdateInput['action']): HubError {
  const next =
    task.status === 'pending'
      ? 'Accept it first.'
      : task.status === 'in_progress'
        ? 'Another session may be working on it. Only finish it if you are the one who accepted it.'
        : 'It already ended, so there is nothing left to change.';
  return new HubError('invalid_transition', `cannot "${action}" a task that is ${task.status}. ${next}`);
}
