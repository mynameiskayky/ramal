import { randomUUID } from 'node:crypto';
import { HubError } from './errors.ts';
import type { Task } from './tasks.ts';

export type Choice = 'once' | 'deny';

export interface CommandInput {
  prompt_id: string;
  command: string;
  description: string;
  expires_in_s: number | null;
}

export interface Question {
  id: string;
  prompt_id: string;
  command: string;
  description: string;
  expires_at: number | null;
  task: Task;
  choice: Choice | null;
}

interface Held {
  question: Question;
  openCalls: number;
  lastCall: number;
  /** The connector closed its call. The question hides, but an answer already given is kept for its return. */
  hungUp: boolean;
}

/** The connector asks again as soon as a call ends, so a longer silence means it stopped asking. */
const GAP_MS = 5_000;
const FORGET_MS = 60_000;
const MAX_PER_TASK = 20;

/**
 * Commands an agent stopped at, waiting for the owner. Only in memory: the connector keeps asking,
 * so after a restart the question comes back, and no command is ever written to disk.
 */
export class Commands {
  readonly #now: () => number;
  readonly #changed: () => void;
  readonly #held = new Map<string, Held>();

  constructor(now: () => number, changed: () => void) {
    this.#now = now;
    this.#changed = changed;
  }

  /** The same question gives the same entry, so an answer lost on the way back is given again. */
  open(task: Task, input: CommandInput): Question {
    const key = `${task.id} ${input.prompt_id}`;
    const known = this.#held.get(key)?.question;
    if (known) {
      // An answer belongs to the exact command the owner saw.
      if (known.command === input.command) return known;
      throw new HubError('invalid_input', 'this prompt_id was already used for another command.');
    }
    if ([...this.#held.values()].filter(({ question }) => question.task.id === task.id).length >= MAX_PER_TASK) {
      throw new HubError('rate_limited', 'this task already has too many commands waiting.');
    }
    const { prompt_id, command, description, expires_in_s } = input;
    const expires_at = expires_in_s === null ? null : this.#now() + expires_in_s * 1000;
    const question = { id: randomUUID(), task, prompt_id, command, description, expires_at, choice: null };
    this.#held.set(key, { question, openCalls: 0, lastCall: this.#now(), hungUp: false });
    return question;
  }

  /** Keeps the question on the page while the connector's call lasts. */
  async asking<T>(question: Question, signal: AbortSignal, wait: () => Promise<T>): Promise<T> {
    const held = this.#held.get(`${question.task.id} ${question.prompt_id}`)!;
    held.openCalls += 1;
    held.hungUp = false;
    try {
      return await wait();
    } finally {
      held.openCalls -= 1;
      held.lastCall = this.#now();
      held.hungUp = signal.aborted;
    }
  }

  waiting(): Question[] {
    return [...this.#held.values()].filter((held) => this.#isWaiting(held)).map(({ question }) => question);
  }

  /** False when the question is gone or already answered. */
  decide(id: string, choice: Choice): boolean {
    const held = [...this.#held.values()].find(({ question }) => question.id === id);
    if (!held || !this.#isWaiting(held)) return false;
    held.question.choice = choice;
    this.#changed();
    return true;
  }

  #isWaiting({ question, openCalls, lastCall, hungUp }: Held): boolean {
    const now = this.#now();
    const asked = openCalls > 0 || (!hungUp && now - lastCall < GAP_MS);
    const inTime = question.expires_at === null || question.expires_at > now;
    return asked && inTime && question.choice === null;
  }

  /** Runs every now and then, so no command outlives its task for long. */
  sweep(): void {
    for (const [key, { openCalls, lastCall }] of this.#held) {
      if (openCalls === 0 && this.#now() - lastCall > FORGET_MS) this.#held.delete(key);
    }
  }
}
