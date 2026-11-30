import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventLog } from './events';
import { type DB, now } from './store';

export interface BlobRef {
  blob: string;
  mime: string;
}

export const BLOB_REF_SCHEMA = {
  type: 'object',
  properties: { blob: { type: 'string' }, mime: { type: 'string' } },
  required: ['blob', 'mime'],
} as const;

/** Content-addressed storage for images, audio and other binary results. */
export class Blobs {
  constructor(
    private db: DB,
    private dir: string,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  put(data: Buffer, mime: string): BlobRef {
    const hash = createHash('sha256').update(data).digest('hex');
    const path = join(this.dir, hash);
    if (!existsSync(path)) writeFileSync(path, data);
    this.db
      .prepare(`INSERT OR IGNORE INTO blobs (hash, mime, size, created_at) VALUES (?, ?, ?, ?)`)
      .run(hash, mime, data.length, now());
    return { blob: hash, mime };
  }

  get(hash: string): { data: Buffer; mime: string } | undefined {
    if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
    const row = this.db.prepare(`SELECT mime FROM blobs WHERE hash = ?`).get(hash) as { mime: string } | undefined;
    if (!row) return undefined;
    return { data: readFileSync(join(this.dir, hash)), mime: row.mime };
  }
}

export type FactKind = 'observed' | 'inferred' | 'asserted';

export interface Fact {
  id: number;
  kind: FactKind;
  statement: string;
  confidence: number | null;
  createdAt: number;
  expiresAt: number | null;
}

/**
 * What the environment currently believes, with how it came to believe it.
 * A model's reading of a camera frame is `inferred` and short-lived; it is
 * never stored as though it had been observed directly.
 */
export class Facts {
  constructor(
    private db: DB,
    private log: EventLog,
  ) {}

  add(kind: FactKind, statement: string, opts: { confidence?: number; ttlMs?: number; sourceEvent?: number } = {}): void {
    const t = now();
    this.db
      .prepare(
        `INSERT INTO facts (kind, statement, confidence, source_event, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(kind, statement, opts.confidence ?? null, opts.sourceEvent ?? null, t, opts.ttlMs ? t + opts.ttlMs : null);
    this.log.append({ type: 'fact.added', data: { kind, statement, confidence: opts.confidence, ttlMs: opts.ttlMs } });
  }

  /** Facts that have not expired, newest first. */
  current(limit = 20): Fact[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM facts WHERE expires_at IS NULL OR expires_at > ? ORDER BY id DESC LIMIT ?`,
        )
        .all(now(), limit) as any[]
    ).map((r) => ({
      id: r.id,
      kind: r.kind,
      statement: r.statement,
      confidence: r.confidence,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
  }
}

export type SensorKind = 'camera' | 'screen';

export interface SensorFrame {
  data: Buffer;
  mime: string;
}

/**
 * Sensors live in the interface, not the runtime. The runtime asks for one
 * reading when a plan needs it; nothing is captured otherwise.
 */
export class Sensors {
  private handler?: (kind: SensorKind, signal: AbortSignal) => Promise<SensorFrame>;

  attach(handler: ((kind: SensorKind, signal: AbortSignal) => Promise<SensorFrame>) | undefined): void {
    this.handler = handler;
  }

  capture(kind: SensorKind, signal: AbortSignal): Promise<SensorFrame> {
    if (!this.handler) return Promise.reject(new Error(`no interface is connected to provide the ${kind}`));
    return this.handler(kind, signal);
  }
}
