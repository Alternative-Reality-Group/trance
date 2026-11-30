/**
 * Sequential versus concurrent execution of the same plan.
 *
 * The step latencies are simulated, so this measures the scheduler and the
 * shape of the plan, not any real model. Rerun it with real capabilities once
 * they exist; the figures come from the event log either way.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planMetrics } from '../src/core/kernel/metrics';
import { createRuntime } from '../src/core/kernel/runtime';
import { nodePlatform } from '../src/platforms/node';
import type { Plan } from '../src/core/kernel/scheduler';
import { sleep } from '../src/core/kernel/util';

const rt = createRuntime({ platform: nodePlatform({ dbPath: join(mkdtempSync(join(tmpdir(), 'trance-bench-')), 'trance.db') }) });
rt.registry.register(
  {
    name: 'sim.work',
    version: 1,
    description: 'Simulated work',
    tier: 'builtin',
    input: { type: 'object' },
    output: { type: 'object' },
    effects: [],
    idempotent: true,
  },
  async (input, ctx) => (await sleep(input.ms, ctx.signal), {}),
);

const step = (id: string, ms: number, after: string[] = []) => ({ id, cap: 'sim.work', in: { ms }, after });

const scenarios: Record<string, Plan> = {
  // Four independent analyses feeding one summary.
  'fan-out then join': {
    intent: 'analyse',
    nodes: [
      step('a', 300),
      step('b', 300),
      step('c', 300),
      step('d', 300),
      step('summary', 200, ['a', 'b', 'c', 'd']),
    ],
  },
  // A chain: perceive, then generate, then display. Nothing to parallelise.
  'strict chain': {
    intent: 'chain',
    nodes: [step('see', 200), step('make', 600, ['see']), step('show', 20, ['make'])],
  },
  // One quick useful result alongside slow background work.
  'quick result plus slow work': {
    intent: 'mixed',
    nodes: [step('slow', 800), step('quick', 30), step('slower', 900)],
  },
};

const rows: Record<string, unknown>[] = [];
for (const [name, plan] of Object.entries(scenarios)) {
  for (const mode of ['sequential', 'concurrent'] as const) {
    const run = rt.scheduler.run(plan, mode);
    await run.done;
    const m = planMetrics(rt.log, run.id);
    rows.push({
      scenario: name,
      mode,
      'first result (ms)': Math.round(m.firstResultMs!),
      'total (ms)': Math.round(m.totalMs!),
      'work (ms)': Math.round(m.workMs),
      'overhead (ms)': mode === 'sequential' ? Math.round(m.totalMs! - m.workMs) : '',
      parallelism: m.parallelism!.toFixed(2),
    });
  }
}
console.table(rows);
rt.close();
