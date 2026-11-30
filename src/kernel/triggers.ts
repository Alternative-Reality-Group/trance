import { randomUUID } from 'node:crypto';
import type { Event, EventLog } from './events';
import { type DB, now } from './store';

/**
 * A standing instruction: run one capability with a fixed input whenever
 * certain events happen, every so often, or both. This is how a surface stays
 * live: a capability that redraws it, plus a trigger on what it depends on.
 */
export interface TriggerSpec {
  id: string;
  cap: string;
  input: Record<string, unknown>;
  /** Event types that start a run. A trailing `*` matches a prefix, e.g. `capability.*`. */
  on: string[];
  /** Also run on this interval, in milliseconds. */
  everyMs?: number;
  /** Shown to the user while it runs. */
  label?: string;
}

export class TriggerError extends Error {}

/** Events a trigger may not listen to: the ones its own runs produce, which would make it loop. */
const OWN_OUTPUT = ['surface.', 'node.', 'plan.', 'model.', 'approval.', 'trigger.', 'planner.', 'speech.', 'listening.', 'error'];
const MIN_INTERVAL_MS = 1000;
const MAX_TRIGGERS = 50;
/** Events arriving close together cause one run, not one each. */
const SETTLE_MS = 150;

const matches = (pattern: string, type: string) =>
  pattern.endsWith('*') ? type.startsWith(pattern.slice(0, -1)) : pattern === type;

/** Starts a run of a trigger's capability. Returns a promise that settles when the run ends. */
export type Fire = (spec: TriggerSpec) => Promise<unknown>;

export class Triggers {
  private timers = new Map<string, ReturnType<typeof setInterval>>();
  private settling = new Map<string, ReturnType<typeof setTimeout>>();
  /** Triggers with a run in flight, and whether another run was asked for meanwhile. */
  private running = new Map<string, boolean>();
  private unsubscribe?: () => void;
  private fire?: Fire;

  constructor(
    private db: DB,
    private log: EventLog,
  ) {}

  /** Begin acting on stored triggers. Until this is called, triggers are only recorded. */
  start(fire: Fire): void {
    this.fire = fire;
    this.unsubscribe = this.log.subscribe((e) => this.onEvent(e));
    for (const spec of this.list()) this.arm(spec, true);
  }

  stop(): void {
    this.unsubscribe?.();
    for (const t of this.timers.values()) clearInterval(t);
    for (const t of this.settling.values()) clearTimeout(t);
    this.timers.clear();
    this.settling.clear();
    this.fire = undefined;
  }

  list(): TriggerSpec[] {
    return (this.db.prepare(`SELECT spec FROM triggers WHERE enabled = 1 ORDER BY created_at`).all() as any[]).map((r) =>
      JSON.parse(r.spec),
    );
  }

  /** Add a trigger, or replace the one with the same id. It runs once straight away. */
  create(input: Omit<TriggerSpec, 'id'> & { id?: string }): TriggerSpec {
    const on = [...new Set(input.on ?? [])];
    for (const pattern of on) {
      if (!/^[a-z][a-z0-9_.]*\*?$/.test(pattern)) throw new TriggerError(`"${pattern}" is not an event type`);
      if (OWN_OUTPUT.some((p) => pattern.startsWith(p) || p.startsWith(pattern.replace(/\*$/, '')))) {
        throw new TriggerError(
          `a trigger cannot listen to "${pattern}": runs produce those events themselves and it would loop`,
        );
      }
    }
    if (input.everyMs !== undefined && !(input.everyMs >= MIN_INTERVAL_MS)) {
      throw new TriggerError(`the interval must be at least ${MIN_INTERVAL_MS / 1000} second`);
    }
    if (!on.length && !input.everyMs) throw new TriggerError('a trigger needs events to listen to, an interval, or both');
    const spec: TriggerSpec = {
      id: input.id ?? `trg_${randomUUID().slice(0, 8)}`,
      cap: input.cap,
      input: input.input ?? {},
      on,
      ...(input.everyMs ? { everyMs: input.everyMs } : {}),
      ...(input.label ? { label: input.label } : {}),
    };
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(spec.id)) throw new TriggerError(`invalid trigger id "${spec.id}"`);
    const replacing = this.list().some((t) => t.id === spec.id);
    if (!replacing && this.list().length >= MAX_TRIGGERS) throw new TriggerError(`at most ${MAX_TRIGGERS} triggers`);
    this.disarm(spec.id);
    this.db
      .prepare(
        `INSERT INTO triggers (id, spec, enabled, created_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET spec = excluded.spec, enabled = 1`,
      )
      .run(spec.id, JSON.stringify(spec), now());
    this.log.append({ type: 'trigger.created', data: spec });
    this.arm(spec, true);
    return spec;
  }

  remove(id: string): void {
    if (!this.list().some((t) => t.id === id)) throw new TriggerError(`there is no trigger "${id}"`);
    this.disarm(id);
    this.db.prepare(`DELETE FROM triggers WHERE id = ?`).run(id);
    this.log.append({ type: 'trigger.removed', data: { id } });
  }

  /** Remove every trigger that runs this capability, e.g. because it was deleted. */
  removeFor(cap: string): void {
    for (const t of this.list()) if (t.cap === cap) this.remove(t.id);
  }

  private arm(spec: TriggerSpec, runNow: boolean): void {
    if (!this.fire) return;
    if (spec.everyMs) this.timers.set(spec.id, setInterval(() => this.request(spec.id), spec.everyMs));
    if (runNow) this.request(spec.id);
  }

  private disarm(id: string): void {
    clearInterval(this.timers.get(id));
    clearTimeout(this.settling.get(id));
    this.timers.delete(id);
    this.settling.delete(id);
  }

  private onEvent(e: Event): void {
    if (e.type.startsWith('trigger.')) return;
    for (const spec of this.list()) {
      if (spec.on.some((p) => matches(p, e.type))) this.request(spec.id);
    }
  }

  /** Ask for a run. Requests close together, or made while a run is going, collapse into one. */
  private request(id: string): void {
    if (this.running.has(id)) {
      this.running.set(id, true);
      return;
    }
    if (this.settling.has(id)) return;
    this.settling.set(
      id,
      setTimeout(() => {
        this.settling.delete(id);
        const spec = this.list().find((t) => t.id === id);
        if (!spec || !this.fire) return;
        this.running.set(id, false);
        Promise.resolve()
          .then(() => this.fire!(spec))
          .catch((err) => this.log.append({ type: 'trigger.failed', data: { id, error: (err as Error).message } }))
          .finally(() => {
            const again = this.running.get(id);
            this.running.delete(id);
            if (again) this.request(id);
          });
      }, SETTLE_MS),
    );
  }
}
