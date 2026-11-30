/**
 * Drive the runtime from the command line with the live models, printing what happens.
 * Approvals are granted automatically, so use it only for trying things out.
 *   npx tsx scripts/try.ts "first request" "second request"
 * Set DB to a file path to keep the environment between runs.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/platforms/node/server';

async function main() {
  const s = await startServer({ dbPath: process.env.DB ?? join(mkdtempSync(join(tmpdir(), 'try-')), 'env.db'), port: 0 });
  const t0 = Date.now();
  let planning = 0;
  let last = Date.now();
  s.rt.log.subscribe((e) => {
    last = Date.now();
    if (e.type === 'planner.started') planning++;
    if (e.type === 'planner.done' || e.type === 'error') planning = Math.max(0, planning - 1);
    if (e.type === 'approval.requested') {
      console.log(`        [auto-approving: ${e.data.effects.join(', ')}]`);
      setTimeout(() => s.rt.scheduler.resolveApproval(e.planId!, e.nodeId!, true, { remember: true }), 10);
    }
    const t = `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
    if (e.type === 'utterance') console.log(`\n${t} USER   ${e.data.text.slice(0, 220)}`);
    else if (e.type === 'reply') console.log(`${t} REPLY  ${e.data.text}`);
    else if (e.type === 'node.started') console.log(`${t} step   ${e.data.label ?? ''} (${e.data.cap})`);
    else if (e.type === 'node.progress') console.log(`${t}   ..   ${e.data.message}`);
    else if (e.type === 'node.failed') console.log(`${t} FAILED ${e.data.error}`);
    else if (e.type === 'capability.drafted') {
      const code = e.data.code.split('\n').map((l: string) => `         | ${l}`).join('\n');
      console.log(`${t} code   hosts=${JSON.stringify(e.data.hosts)} store=${e.data.store} tests=${e.data.tests.length}\n${code}`);
    } else if (['error', 'planner.rejected', 'capability.impossible'].includes(e.type)) {
      console.log(`${t} ${e.type} ${JSON.stringify(e.data).slice(0, 300)}`);
    }
  });
  const running = () => (s.rt.db.prepare(`SELECT count(*) n FROM plans WHERE status = 'running'`).get() as { n: number }).n;
  for (const u of process.argv.slice(2)) {
    await s.session.utterance(u);
    // Follow-ups start by themselves, so wait for quiet rather than for one plan.
    while (planning > 0 || running() > 0 || Date.now() - last < 2000) await new Promise((r) => setTimeout(r, 200));
  }
  const made = s.rt.registry.list().filter((m) => m.tier === 'generated');
  console.log('\nGenerated capabilities:', made.map((m) => `${m.name} v${m.version}`).join(', ') || '(none)');
  await s.close();
}

main().catch((e) => (console.error(e), process.exit(1)));
