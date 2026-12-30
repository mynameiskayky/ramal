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
  accepted_at: number | null;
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
    accepted_at: row.accepted_at as number | null,
  };
}

/** Tasks between two agents: send once, accept once, finish once. */
export class Tasks {
  readonly #sql: Sql;
  readonly #agents: Agents;
  readonly #now: () => number;
  readonly #changed: () => void;

  /** `changed` runs after every new task or new status, so whoever is waiting can look again. */
  constructor(sql: Sql, agents: Agents, now: () => number = Date.now, changed: () => void = () => {}) {
    this.#sql = sql;
    this.#agents = agents;
    this.#now = now;
    this.#changed = changed;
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
    const sent = this.#sql.transaction(() => {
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
    if (!sent.duplicate) this.#changed();
    return sent;
  }

  get(viewer: string, id: string): Task {
    const task = this.#visible(viewer, id);
    this.#markSeen(viewer, [task]);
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
      `SELECT * FROM tasks WHERE from_agent = ? AND status IN ('done', 'failed') AND (updated_at >= ? OR sender_notified < 2)
       ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      agent,
      this.#now() - RESULTS_WINDOW_MS,
      limit + 1,
    );
    const shown = { to_do: to_do.slice(0, limit).map(toTask), results: results.slice(0, limit).map(toTask) };
    this.#markSeen(agent, [...shown.to_do, ...shown.results]);
    return {
      ...shown,
      more_to_do: to_do.length > limit,
      more_results: results.length > limit,
    };
  }

  /** Counts what this agent has not seen yet. Each task is counted once. Undefined when there is nothing. */
  takeNews(agent: string): { to_do: number; results: number } | undefined {
    const news = this.#sql.transaction(() => ({
      to_do: this.#sql.run(
        `UPDATE tasks SET receiver_notified = 1
         WHERE to_agent = ? AND status = 'pending' AND receiver_notified = 0 RETURNING id`,
        agent,
      ).length,
      results: this.#sql.run(
        `UPDATE tasks SET sender_notified = 1
         WHERE from_agent = ? AND status IN ('done', 'failed') AND sender_notified = 0 RETURNING id`,
        agent,
      ).length,
    }));
    return news.to_do + news.results > 0 ? news : undefined;
  }

  /**
   * What a connector should be working on: new tasks, and the ones this computer had accepted before it
   * stopped. Another computer never gets those, because it could not tell that they already ran.
   */
  forConnector(connector: string, instance: string, busy: string[], room: number): Task[] {
    return this.#sql
      .run(
        `SELECT t.* FROM tasks t JOIN agents a ON a.id = t.to_agent
         WHERE a.connector_id = ?
           AND (t.status = 'pending' OR (t.status = 'in_progress' AND t.accepted_by = ?))
           AND t.id NOT IN (SELECT value FROM json_each(?))
         ORDER BY t.created_at, t.rowid LIMIT ?`,
        connector,
        instance,
        JSON.stringify(busy),
        room,
      )
      .map(toTask);
  }

  updateAsConnector(connector: string, instance: string, id: string, input: UpdateInput): Task {
    const task = this.#find(id);
    if (!task || this.#agents.connectorOf(task.to) !== connector) throw notFound(id);
    return this.#update(task, input, instance);
  }

  update(agent: string, id: string, input: UpdateInput): Task {
    const task = this.#visible(agent, id);
    if (task.to !== agent) {
      throw new HubError('not_your_task', `you sent task "${id}", so only "${task.to}" can change it.`);
    }
    return this.#update(task, input, 'agent');
  }

  /** For when `from` loses access: what did not start will not start. Without `to`, covers every receiver. */
  cancelWaiting(from: string, to: string | null = null): { cancelled: number; running: number } {
    const [row] = this.#sql.run(
      `SELECT COUNT(*) AS total FROM tasks
       WHERE from_agent = ? AND to_agent = COALESCE(?, to_agent) AND status = 'in_progress'`,
      from,
      to,
    );
    const cancelled = this.#sql.run(
      `UPDATE tasks SET status = 'failed', updated_at = ?,
         result = 'cancelled: the access used to send this task was taken back before it started. Nothing was done.'
       WHERE from_agent = ? AND to_agent = COALESCE(?, to_agent) AND status = 'pending' RETURNING id`,
      this.#now(),
      from,
      to,
    ).length;
    return { cancelled, running: Number(row!.total) };
  }

  #update(task: Task, input: UpdateInput, by: string): Task {
    const accepting = input.action === 'accept';
    const text = input.text?.trim() ? input.text : null;
    if (!accepting && text === null) {
      throw new HubError(
        'invalid_input',
        `"${input.action}" needs a text. Send the result, or the reason it failed.`,
      );
    }
    // The status check lives in the UPDATE itself, so two sessions can never both win.
    const now = this.#now();
    const [row] = accepting
      ? this.#sql.run(
          `UPDATE tasks SET status = 'in_progress', accepted_by = ?, accepted_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending' RETURNING *`,
          by,
          now,
          now,
          task.id,
        )
      : this.#sql.run(
          `UPDATE tasks SET status = ?, result = ?, updated_at = ?
           WHERE id = ? AND status = 'in_progress' AND accepted_by = ? RETURNING *`,
          input.action === 'done' ? 'done' : 'failed',
          text,
          now,
          task.id,
          by,
        );
    if (!row) throw invalidTransition(this.#find(task.id)!, input.action);
    this.#changed();
    return toTask(row);
  }

  #visible(viewer: string, id: string): Task {
    const task = this.#find(id);
    if (!task || (task.from !== viewer && task.to !== viewer)) throw notFound(id);
    return task;
  }

  /** What an agent already read should not wake it up later. */
  #markSeen(viewer: string, tasks: Task[]): void {
    for (const { id, from, status } of tasks) {
      const ended = status === 'done' || status === 'failed';
      if (from !== viewer) this.#sql.run('UPDATE tasks SET receiver_notified = 1 WHERE id = ?', id);
      else if (ended) this.#sql.run('UPDATE tasks SET sender_notified = 2 WHERE id = ?', id);
    }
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
    const parent = this.#visible(from, input.reply_to);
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
