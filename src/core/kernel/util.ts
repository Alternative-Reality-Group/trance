export class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** Reject as soon as the signal aborts, even if the underlying work ignores it. */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e)),
    );
  });
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** Counting semaphore with FIFO waiters that leave the queue when cancelled. */
export class Semaphore {
  private free: number;
  private queue: Array<() => void> = [];

  constructor(limit: number) {
    this.free = limit;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    const makeRelease = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = this.queue.shift();
        if (next) next();
        else this.free++;
      };
    };
    if (signal?.aborted) return Promise.reject(new Cancelled());
    if (this.free > 0) {
      this.free--;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(makeRelease());
      };
      const onAbort = () => {
        const i = this.queue.indexOf(grant);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new Cancelled());
      };
      this.queue.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(new Cancelled())), { once: true });
  });

/** Milliseconds since the epoch, with sub-millisecond precision where the platform has it. */
export function now(): number {
  const p = (globalThis as { performance?: { timeOrigin?: number; now(): number } }).performance;
  return p?.timeOrigin ? p.timeOrigin + p.now() : Date.now();
}

/**
 * A random UUID (version 4). Uses only `crypto.getRandomValues`, which every
 * platform has, unlike `crypto.randomUUID`, which needs a secure context.
 */
export function randomId(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A signal that aborts when any of the given signals does (`AbortSignal.any`, which not every platform has). */
export function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  const controller = new AbortController();
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

/** A signal that aborts after `ms` (`AbortSignal.timeout`, which not every platform has). */
export function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(new Error(`timed out after ${ms} ms`)), ms);
  (t as { unref?: () => void }).unref?.();
  return controller.signal;
}

/** A deep copy of JSON data. Everything the runtime stores is JSON. */
export const jsonClone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
