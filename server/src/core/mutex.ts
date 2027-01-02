export interface AsyncMutexOptions {
  /** 可选时钟函数（毫秒），默认取 Date.now() */
  now?: () => number;
  /** 可选慢等待告警阈值（毫秒）；超过时触发 onSlowWait */
  getSlowWaitMs?: () => number;
  /** 锁等待时间超过阈值时的回调（绝不抛错影响业务） */
  onSlowWait?: (waitMs: number) => void;
}

/**
 * 轻量异步互斥锁：供 DirectEngine（ChatTurnLock）与 MemoryTools（MemoryWriteMutex）复用，
 * 避免在多个模块重复手写 Promise 链式队列样板。
 */
export class AsyncMutex {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly opts?: AsyncMutexOptions) {}

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const startMs = this.opts?.onSlowWait ? (this.opts.now?.() ?? Date.now()) : 0;
    let release!: () => void;
    const prev = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    if (this.opts?.onSlowWait) {
      const waitedMs = Math.max(0, (this.opts.now?.() ?? Date.now()) - startMs);
      const threshold = this.opts.getSlowWaitMs?.() ?? 2_000;
      if (waitedMs >= threshold) {
        try {
          this.opts.onSlowWait(waitedMs);
        } catch {
          // 观测回调异常绝不阻断互斥锁业务执行
        }
      }
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
