import { type DB, type SqlValue, now } from './store';

/** Who caused an event. The model can propose; only the runtime and user act. */
export type Actor = 'user' | 'model' | 'runtime' | `capability:${string}`;

export interface EventInput {
  type: string;
  actor?: Actor;
  planId?: string;
  nodeId?: string;
  causedBy?: number;
  data?: unknown;
}

export interface Event {
  id: number;
  ts: number;
  type: string;
  actor: Actor;
  planId: string | null;
  nodeId: string | null;
  causedBy: number | null;
  data: any;
}

export interface EventQuery {
  planId?: string;
  type?: string;
  afterId?: number;
}

/**
 * The single append-only record of everything the environment does.
 * The interface, the audit trail, metrics and narration are all read from it.
 */
export class EventLog {
  private listeners = new Set<(e: Event) => void>();
  private insert;

  constructor(private db: DB) {
    this.insert = db.prepare(
      `INSERT INTO events (ts, type, actor, plan_id, node_id, caused_by, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  append(input: EventInput): Event {
    const event: Event = {
      id: 0,
      ts: now(),
      type: input.type,
      actor: input.actor ?? 'runtime',
      planId: input.planId ?? null,
      nodeId: input.nodeId ?? null,
      causedBy: input.causedBy ?? null,
      data: input.data ?? {},
    };
    const res = this.insert.run(
      event.ts,
      event.type,
      event.actor,
      event.planId,
      event.nodeId,
      event.causedBy,
      JSON.stringify(event.data),
    );
    event.id = Number(res.lastInsertRowid);
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // A faulty subscriber must not break the operation that emitted the event.
      }
    }
    return event;
  }

  subscribe(fn: (e: Event) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  query(q: EventQuery = {}): Event[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (q.planId !== undefined) (where.push('plan_id = ?'), args.push(q.planId));
    if (q.type !== undefined) (where.push('type = ?'), args.push(q.type));
    if (q.afterId !== undefined) (where.push('id > ?'), args.push(q.afterId));
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`;
    return (this.db.prepare(sql).all(...args) as any[]).map((r) => ({
      id: r.id,
      ts: r.ts,
      type: r.type,
      actor: r.actor,
      planId: r.plan_id,
      nodeId: r.node_id,
      causedBy: r.caused_by,
      data: JSON.parse(r.data),
    }));
  }
}
