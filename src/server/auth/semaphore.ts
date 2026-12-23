import 'server-only';

export class BusyError extends Error {
  override name = 'BusyError';
}

/** Lets `max` jobs run at once. The others wait up to `maxWaitMs`, then get a BusyError. */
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
}
