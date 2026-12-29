/** Lets a request wait until something changes, without asking the database in a loop. */
export class Bell {
  readonly #waiting = new Set<() => void>();
  #closed = false;

  ring(): void {
    for (const wake of [...this.#waiting]) wake();
  }

  /** Ends every wait now and refuses new ones. */
  close(): void {
    this.#closed = true;
    this.ring();
  }

  /** Runs `check` now and after every ring, until it returns a value or the time is over. */
  async until<T>(check: () => T | undefined, ms: number, signal?: AbortSignal): Promise<T | undefined> {
    const deadline = performance.now() + ms;
    for (;;) {
      if (signal?.aborted) return undefined;
      const value = check();
      const left = deadline - performance.now();
      if (value !== undefined || this.#closed || left <= 0) return value;
      await this.#next(left, signal);
    }
  }

  #next(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#waiting.delete(wake);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#waiting.add(wake);
      signal?.addEventListener('abort', wake);
    });
  }
}
