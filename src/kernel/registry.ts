import { Ajv, type ValidateFunction } from 'ajv';
import type { EventLog } from './events';
import { type DB, now } from './store';

/**
 * builtin   — shipped with the runtime, runs in-process, trusted.
 * composite — a saved plan; its inner nodes are policed individually.
 * generated — written at runtime, runs only inside the sandbox, untrusted.
 */
export type Tier = 'builtin' | 'composite' | 'generated';

export type JsonSchema = Record<string, unknown>;

export interface Manifest {
  /** Dotted lowercase name, e.g. `collection.insert`. */
  name: string;
  version: number;
  description: string;
  tier: Tier;
  input: JsonSchema;
  output: JsonSchema;
  /**
   * Everything this capability can touch beyond its own inputs, e.g.
   * `store.write`, `sensor.camera`, `network:api.example.com`, `model:vision`.
   * An empty list means a pure function. The policy gate enforces this list.
   */
  effects: string[];
  /** Safe to run again after an interruption. */
  idempotent: boolean;
  /** Cannot be undone; always needs the user's approval. */
  irreversible?: boolean;
  /** Named pools this capability draws from; the scheduler limits each pool. */
  resources?: string[];
  timeoutMs?: number;
}

export interface CapContext<S = unknown> {
  planId: string;
  nodeId: string;
  /** Aborts when the user stops the plan. Long work must honour it. */
  signal: AbortSignal;
  /** Report what is happening now, for the live plan view and spoken narration. */
  progress(message: string, fraction?: number): void;
  services: S;
}

export type CapImpl<S = unknown> = (input: any, ctx: CapContext<S>) => unknown | Promise<unknown>;

export interface Capability<S = unknown> {
  manifest: Manifest;
  impl: CapImpl<S>;
}

interface Entry<S> extends Capability<S> {
  transient: boolean;
  checkIn: ValidateFunction;
  checkOut: ValidateFunction;
}

const NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export class Registry<S = unknown> {
  private ajv = new Ajv({ allErrors: true, strict: false, logger: false });
  private entries = new Map<string, Entry<S>>();

  constructor(
    private db: DB,
    private log: EventLog,
  ) {}

  /**
   * Add or replace a capability. Takes effect immediately: the next plan node
   * that names it will find it, with no restart.
   */
  register(manifest: Manifest, impl: CapImpl<S>, source?: string, opts: { transient?: boolean } = {}): void {
    if (!NAME.test(manifest.name)) {
      throw new Error(`invalid capability name "${manifest.name}"`);
    }
    const existing = this.entries.get(manifest.name);
    if (existing && existing.manifest.tier === 'builtin' && manifest.tier !== 'builtin') {
      throw new Error(`"${manifest.name}" is built in and cannot be replaced by a ${manifest.tier} capability`);
    }
    let checkIn: ValidateFunction, checkOut: ValidateFunction;
    try {
      checkIn = this.ajv.compile(manifest.input);
      checkOut = this.ajv.compile(manifest.output);
    } catch (e) {
      throw new Error(`"${manifest.name}" has an invalid schema: ${(e as Error).message}`);
    }
    this.entries.set(manifest.name, { manifest, impl, checkIn, checkOut, transient: !!opts.transient });
    // A transient entry exists only to check a candidate; it is never stored or offered for use.
    if (opts.transient) return;
    this.db
      .prepare(
        `INSERT INTO capabilities (name, version, tier, manifest, source, registered_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET version = excluded.version, tier = excluded.tier,
           manifest = excluded.manifest, source = excluded.source, registered_at = excluded.registered_at`,
      )
      .run(manifest.name, manifest.version, manifest.tier, JSON.stringify(manifest), source ?? null, now());
    // Built-ins re-register on every start; only log when something actually changed.
    if (!existing || JSON.stringify(existing.manifest) !== JSON.stringify(manifest)) {
      this.log.append({
        type: 'capability.registered',
        data: { name: manifest.name, version: manifest.version, tier: manifest.tier, effects: manifest.effects },
      });
    }
  }

  /** Remove a capability. Plans written afterwards can no longer use it. */
  unregister(name: string): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    this.entries.delete(name);
    if (entry.transient) return;
    this.db.prepare(`DELETE FROM capabilities WHERE name = ?`).run(name);
    this.log.append({ type: 'capability.removed', data: { name } });
  }

  get(name: string): Capability<S> | undefined {
    return this.entries.get(name);
  }

  list(): Manifest[] {
    return [...this.entries.values()].filter((e) => !e.transient).map((e) => e.manifest);
  }

  /** Manifests and source saved by earlier sessions, for loaders to rehydrate. */
  stored(tier: Tier): Array<{ manifest: Manifest; source: string | null }> {
    return (this.db.prepare(`SELECT manifest, source FROM capabilities WHERE tier = ?`).all(tier) as any[]).map(
      (r) => ({ manifest: JSON.parse(r.manifest), source: r.source }),
    );
  }

  /** Returns a description of the problem, or null when the value conforms. */
  checkInput(name: string, value: unknown): string | null {
    return this.check(this.entries.get(name)?.checkIn, value);
  }

  checkOutput(name: string, value: unknown): string | null {
    return this.check(this.entries.get(name)?.checkOut, value);
  }

  private check(fn: ValidateFunction | undefined, value: unknown): string | null {
    if (!fn) return 'unknown capability';
    if (fn(value)) return null;
    return this.ajv.errorsText(fn.errors, { dataVar: 'value' });
  }
}
