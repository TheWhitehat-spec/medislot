import 'server-only';

export class BusyError extends Error {
  constructor() {
    super('Server busy');
    this.name = 'BusyError';
  }
}

/** Counting semaphore with a bounded wait (M3: max concurrent argon2 ops, queue up to 1 s, then 503). */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<{ resolve: () => void; timer: NodeJS.Timeout }> = [];

  constructor(
    private readonly max: number,
    private readonly maxWaitMs: number,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.active++;
          resolve();
        },
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new BusyError());
        }, this.maxWaitMs),
      };
      this.waiters.push(waiter);
    });
  }

  private release() {
    this.active--;
    const next = this.waiters.shift();
    if (next) next.resolve();
  }

  get inFlight() {
    return this.active;
  }
}
