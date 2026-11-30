import type { EventLog } from './events';

export interface PlanMetrics {
  /** Plan opened → first step started. */
  firstActivityMs: number | null;
  /** Plan opened → first step finished with a result. */
  firstResultMs: number | null;
  /** Plan opened → plan finished. */
  totalMs: number | null;
  /** Sum of every step's own running time. */
  workMs: number;
  /** workMs / totalMs. Above 1 means steps overlapped. */
  parallelism: number | null;
  modelCalls: number;
  modelMs: number;
  steps: number;
}

/** Derive latency figures for one plan from the event log alone. */
export function planMetrics(log: EventLog, planId: string): PlanMetrics {
  const events = log.query({ planId });
  const opened = events.find((e) => e.type === 'plan.opened');
  const firstStart = events.find((e) => e.type === 'node.started');
  const done = events.filter((e) => e.type === 'node.done');
  const end = events.find((e) => ['plan.done', 'plan.failed', 'plan.cancelled'].includes(e.type));
  const calls = events.filter((e) => e.type === 'model.call');
  const since = (ts?: number) => (opened && ts !== undefined ? ts - opened.ts : null);
  const workMs = done.reduce((sum, e) => sum + (e.data.ms ?? 0), 0);
  const totalMs = since(end?.ts);
  return {
    firstActivityMs: since(firstStart?.ts),
    firstResultMs: since(done[0]?.ts),
    totalMs,
    workMs,
    parallelism: totalMs ? workMs / totalMs : null,
    modelCalls: calls.length,
    modelMs: calls.reduce((sum, e) => sum + (e.data.ms ?? 0), 0),
    steps: events.filter((e) => e.type === 'node.added').length,
  };
}
