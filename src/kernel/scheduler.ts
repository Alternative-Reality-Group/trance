import { randomUUID } from 'node:crypto';
import type { EventLog } from './events';
import type { Policy, Verdict } from './policy';
import type { Registry } from './registry';
import { type DB, now } from './store';
import { Cancelled, Semaphore, abortable, withTimeout } from './util';

/**
 * One step of a plan. `in` may contain `{"$ref": "nodeId.path"}` anywhere a
 * value is expected; it is replaced by that part of an earlier node's output.
 * A node may only refer to nodes that come before it, so a plan can be
 * executed while it is still being written.
 */
export interface PlanNode {
  id: string;
  cap: string;
  in?: unknown;
  /** Plain-language description of this step, shown and spoken while it runs. */
  label?: string;
  /** Ordering constraints that carry no data. */
  after?: string[];
}

export interface Plan {
  intent: string;
  nodes: PlanNode[];
}

export type Mode = 'concurrent' | 'sequential';
export type NodeStatus = 'pending' | 'awaiting_approval' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled';
export type PlanStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface PlanResult {
  id: string;
  status: Exclude<PlanStatus, 'running'>;
  outputs: Record<string, unknown>;
  errors: Record<string, string>;
}

export interface PendingApproval {
  planId: string;
  nodeId: string;
  cap: string;
  label?: string;
  effects: string[];
  input: unknown;
}

export class PlanError extends Error {}

interface NodeState {
  spec: PlanNode;
  seq: number;
  deps: string[];
  status: NodeStatus;
  claimed: boolean;
  output?: unknown;
  error?: string;
  startedAt?: number;
}

const TERMINAL: NodeStatus[] = ['done', 'failed', 'skipped', 'cancelled'];
const NODE_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function isRef(v: unknown): v is { $ref: string } {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).length === 1 &&
    typeof (v as any).$ref === 'string'
  );
}

function collectRefs(v: unknown, out: string[] = []): string[] {
  if (isRef(v)) out.push(v.$ref);
  else if (Array.isArray(v)) v.forEach((x) => collectRefs(x, out));
  else if (typeof v === 'object' && v !== null) Object.values(v).forEach((x) => collectRefs(x, out));
  return out;
}

function resolveRefs(v: unknown, outputOf: (nodeId: string) => unknown): unknown {
  if (isRef(v)) {
    const [nodeId, ...path] = v.$ref.split('.');
    let cur: any = outputOf(nodeId!);
    for (const key of path) cur = cur == null ? undefined : cur[key];
    if (cur === undefined) throw new Error(`"${v.$ref}" has no value`);
    return cur;
  }
  if (Array.isArray(v)) return v.map((x) => resolveRefs(x, outputOf));
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveRefs(x, outputOf)]));
  }
  return v;
}

/** A plan in flight. Nodes can be added until it is sealed; it can be stopped at any time. */
export class PlanRun {
  /** @internal */ nodes = new Map<string, NodeState>();
  /** @internal */ sealed = false;
  /** @internal */ active = 0;
  /** @internal */ cancelled = false;
  /** @internal */ finished = false;
  /** @internal */ controller = new AbortController();
  /** @internal */ settle!: (r: PlanResult) => void;
  readonly done: Promise<PlanResult>;

  constructor(
    readonly id: string,
    readonly intent: string,
    readonly mode: Mode,
    private scheduler: Scheduler<any>,
  ) {
    this.done = new Promise((resolve) => (this.settle = resolve));
  }

  /** Add a step. It starts as soon as the steps it depends on have finished. */
  add(node: PlanNode): void {
    this.scheduler.addNode(this, node);
    this.scheduler.pump(this);
  }

  /** Declare that no more steps are coming. */
  seal(): void {
    this.sealed = true;
    this.scheduler.pump(this);
  }

  /** Stop the plan. Finished steps keep their results; everything else is abandoned. */
  cancel(reason = 'stopped by user'): void {
    this.scheduler.cancel(this, reason);
  }

  status(nodeId: string): NodeStatus | undefined {
    return this.nodes.get(nodeId)?.status;
  }
}

export interface SchedulerOptions<S> {
  services: S;
  /** Maximum simultaneous use of each named resource pool. Unlisted pools are unlimited. */
  limits?: Record<string, number>;
}

/**
 * Runs plans as dependency graphs: a node starts the moment its inputs exist,
 * the policy gate allows it, and its resource pools have room.
 */
export class Scheduler<S = unknown> {
  private pools = new Map<string, Semaphore>();
  private approvals = new Map<string, { resolve: (ok: boolean) => void; info: PendingApproval; verdict: Verdict }>();
  private runs = new Map<string, PlanRun>();

  constructor(
    private db: DB,
    private log: EventLog,
    private registry: Registry<S>,
    private policy: Policy,
    private opts: SchedulerOptions<S>,
  ) {
    for (const [name, limit] of Object.entries(opts.limits ?? {})) this.pools.set(name, new Semaphore(limit));
  }

  /** Start an empty plan that will be filled in as the planner produces steps. */
  open(intent: string, mode: Mode = 'concurrent', opts: { background?: boolean } = {}): PlanRun {
    const run = new PlanRun(randomUUID(), intent, mode, this);
    this.db
      .prepare(`INSERT INTO plans (id, intent, mode, status, created_at) VALUES (?, ?, ?, 'running', ?)`)
      .run(run.id, intent, mode, now());
    this.runs.set(run.id, run);
    // A background plan is the environment's own upkeep; the interface shows it only if it needs attention.
    this.log.append({ type: 'plan.opened', planId: run.id, data: { intent, mode, ...(opts.background ? { background: true } : {}) } });
    return run;
  }

  /** Check a complete plan without running it. Throws PlanError describing the first problem. */
  validate(nodes: PlanNode[]): void {
    const seen = new Map<string, string>();
    for (const node of nodes) {
      this.check(seen, node);
      seen.set(node.id, node.cap);
    }
  }

  /** Run a complete plan. The whole plan is checked first; a bad plan runs nothing. */
  run(plan: Plan, mode: Mode = 'concurrent', opts: { background?: boolean } = {}): PlanRun {
    try {
      this.validate(plan.nodes);
    } catch (e) {
      this.log.append({ type: 'plan.rejected', data: { intent: plan.intent, error: (e as Error).message } });
      throw e;
    }
    const run = this.open(plan.intent, mode, opts);
    for (const node of plan.nodes) this.addNode(run, node);
    run.sealed = true;
    this.pump(run);
    return run;
  }

  get(planId: string): PlanRun | undefined {
    return this.runs.get(planId);
  }

  pendingApprovals(): PendingApproval[] {
    return [...this.approvals.values()].map((a) => a.info);
  }

  /**
   * Answer an approval request. With `remember`, the decision is stored as a
   * grant for that capability so the same question is not asked again.
   */
  resolveApproval(planId: string, nodeId: string, allow: boolean, opts: { remember?: boolean } = {}): void {
    const pending = this.approvals.get(`${planId}/${nodeId}`);
    if (!pending) throw new Error('no approval is pending for that step');
    this.log.append({
      type: 'approval.resolved',
      actor: 'user',
      planId,
      nodeId,
      data: { allow, remember: !!opts.remember },
    });
    if (opts.remember) {
      for (const effect of pending.verdict.asked) {
        if (effect !== 'irreversible') this.policy.grant(pending.info.cap, effect, allow ? 'allow' : 'deny');
      }
    }
    pending.resolve(allow);
  }

  /**
   * Pick up plans that were running when the process last stopped. Finished
   * steps are kept. Interrupted steps run again only if declared idempotent.
   */
  recover(): PlanRun[] {
    const plans = this.db.prepare(`SELECT id, intent, mode FROM plans WHERE status = 'running'`).all() as any[];
    const recovered: PlanRun[] = [];
    for (const p of plans) {
      if (this.runs.has(p.id)) continue;
      const run = new PlanRun(p.id, p.intent, p.mode, this);
      this.runs.set(run.id, run);
      const rows = this.db.prepare(`SELECT * FROM plan_nodes WHERE plan_id = ? ORDER BY seq`).all(p.id) as any[];
      this.log.append({ type: 'plan.recovered', planId: run.id, data: { nodes: rows.length } });
      for (const r of rows) {
        const spec = JSON.parse(r.spec) as PlanNode;
        const node: NodeState = {
          spec,
          seq: r.seq,
          deps: this.depsOf(spec),
          status: r.status,
          claimed: false,
          output: r.output == null ? undefined : JSON.parse(r.output),
          error: r.error ?? undefined,
        };
        run.nodes.set(spec.id, node);
        if (node.status === 'running' || node.status === 'awaiting_approval') {
          const cap = this.registry.get(spec.cap);
          if (node.status === 'awaiting_approval' || cap?.manifest.idempotent) {
            this.setStatus(run, node, 'pending', 'node.requeued', {});
          } else {
            node.error = 'interrupted by a restart and not safe to repeat';
            this.setStatus(run, node, 'failed', 'node.failed', { error: node.error });
          }
        }
      }
      run.sealed = true;
      recovered.push(run);
      this.pump(run);
    }
    return recovered;
  }

  // ---- internals -----------------------------------------------------------

  private depsOf(node: PlanNode): string[] {
    const refs = collectRefs(node.in).map((r) => r.split('.')[0]!);
    return [...new Set([...refs, ...(node.after ?? [])])];
  }

  /** Validate one node against the nodes that precede it. Throws PlanError. */
  private check(earlier: Map<string, string>, node: PlanNode): void {
    const where = `step "${node.id}"`;
    if (!NODE_ID.test(node.id ?? '')) throw new PlanError(`invalid step id "${node.id}"`);
    if (earlier.has(node.id)) throw new PlanError(`duplicate step id "${node.id}"`);
    const cap = this.registry.get(node.cap);
    if (!cap) throw new PlanError(`${where}: no capability named "${node.cap}"`);
    for (const dep of node.after ?? []) {
      if (!earlier.has(dep)) throw new PlanError(`${where}: depends on "${dep}", which is not an earlier step`);
    }
    const refs = collectRefs(node.in);
    for (const ref of refs) {
      const [dep, field] = ref.split('.');
      const depCap = earlier.get(dep!);
      if (!depCap) throw new PlanError(`${where}: refers to "${dep}", which is not an earlier step`);
      const props = this.registry.get(depCap)?.manifest.output.properties as Record<string, unknown> | undefined;
      if (field && props && !(field in props)) {
        throw new PlanError(`${where}: "${depCap}" has no output named "${field}"`);
      }
    }
    if (refs.length === 0) {
      const problem = this.registry.checkInput(node.cap, node.in ?? {});
      if (problem) throw new PlanError(`${where}: invalid input for "${node.cap}": ${problem}`);
    }
  }

  /** @internal */
  addNode(run: PlanRun, node: PlanNode): void {
    if (run.sealed) throw new PlanError('the plan is sealed');
    const earlier = new Map([...run.nodes].map(([id, n]) => [id, n.spec.cap]));
    try {
      this.check(earlier, node);
    } catch (e) {
      this.log.append({
        type: 'node.rejected',
        planId: run.id,
        nodeId: String(node.id),
        data: { error: (e as Error).message },
      });
      throw e;
    }
    const state: NodeState = {
      spec: node,
      seq: run.nodes.size,
      deps: this.depsOf(node),
      status: 'pending',
      claimed: false,
    };
    run.nodes.set(node.id, state);
    this.db.transaction(() => {
      this.db
        .prepare(`INSERT INTO plan_nodes (plan_id, id, seq, spec, status) VALUES (?, ?, ?, ?, 'pending')`)
        .run(run.id, node.id, state.seq, JSON.stringify(node));
      this.log.append({
        type: 'node.added',
        actor: 'model',
        planId: run.id,
        nodeId: node.id,
        data: { cap: node.cap, label: node.label, deps: state.deps },
      });
    })();
  }

  /** @internal */
  cancel(run: PlanRun, reason: string): void {
    if (run.finished || run.cancelled) return;
    run.cancelled = true;
    this.log.append({ type: 'plan.cancel_requested', actor: 'user', planId: run.id, data: { reason } });
    run.controller.abort();
    this.pump(run);
  }

  /** @internal Start every node that is ready; finish the plan when nothing is left. */
  pump(run: PlanRun): void {
    if (run.finished) return;
    // Nodes are stored in plan order, which is a valid dependency order, so a
    // skip decided here is seen by that node's dependents later in this pass.
    for (const node of run.nodes.values()) {
      if (node.status !== 'pending' || node.claimed) continue;
      if (run.cancelled) {
        this.setStatus(run, node, 'cancelled', 'node.cancelled', {});
        continue;
      }
      const deps = node.deps.map((d) => run.nodes.get(d)!);
      const blocker = deps.find((d) => d.status === 'failed' || d.status === 'skipped' || d.status === 'cancelled');
      if (blocker) {
        this.setStatus(run, node, 'skipped', 'node.skipped', { because: blocker.spec.id });
        continue;
      }
      if (!deps.every((d) => d.status === 'done')) continue;
      if (run.mode === 'sequential' && run.active > 0) continue;
      node.claimed = true;
      run.active++;
      void this.execute(run, node);
    }
    if (run.sealed && [...run.nodes.values()].every((n) => TERMINAL.includes(n.status))) this.finish(run);
  }

  private async execute(run: PlanRun, node: NodeState): Promise<void> {
    const signal = run.controller.signal;
    const key = `${run.id}/${node.spec.id}`;
    const releases: Array<() => void> = [];
    try {
      const cap = this.registry.get(node.spec.cap);
      if (!cap) throw new Error(`capability "${node.spec.cap}" is not available`);
      const { manifest } = cap;

      const input = resolveRefs(node.spec.in ?? {}, (id) => run.nodes.get(id)!.output);
      const badInput = this.registry.checkInput(manifest.name, input);
      if (badInput) throw new Error(`invalid input: ${badInput}`);

      const verdict = this.policy.decide(manifest);
      if (verdict.decision === 'deny') {
        throw new Error(`not permitted: ${verdict.denied.join(', ')}`);
      }
      if (verdict.decision === 'ask') {
        const info: PendingApproval = {
          planId: run.id,
          nodeId: node.spec.id,
          cap: manifest.name,
          label: node.spec.label,
          effects: verdict.asked,
          input,
        };
        const answer = new Promise<boolean>((resolve) => this.approvals.set(key, { resolve, info, verdict }));
        this.setStatus(run, node, 'awaiting_approval', 'approval.requested', {
          cap: manifest.name,
          label: node.spec.label,
          effects: verdict.asked,
        });
        if (!(await abortable(answer, signal))) throw new Error('declined by the user');
      }

      for (const pool of [...(manifest.resources ?? [])].sort()) {
        const sem = this.pools.get(pool);
        if (sem) releases.push(await sem.acquire(signal));
      }

      node.startedAt = now();
      this.setStatus(run, node, 'running', 'node.started', { cap: manifest.name, label: node.spec.label });
      const actor = `capability:${manifest.name}` as const;
      let work = Promise.resolve().then(() =>
        cap.impl(input, {
          planId: run.id,
          nodeId: node.spec.id,
          signal,
          services: this.opts.services,
          progress: (message, fraction) =>
            this.log.append({
              type: 'node.progress',
              actor,
              planId: run.id,
              nodeId: node.spec.id,
              data: { message, fraction },
            }),
        }),
      );
      if (manifest.timeoutMs) work = withTimeout(work, manifest.timeoutMs);
      const output = (await abortable(work, signal)) ?? {};

      const badOutput = this.registry.checkOutput(manifest.name, output);
      if (badOutput) throw new Error(`"${manifest.name}" returned an invalid result: ${badOutput}`);
      node.output = output;
      this.setStatus(run, node, 'done', 'node.done', { cap: manifest.name, ms: now() - node.startedAt });
    } catch (e) {
      if (e instanceof Cancelled || signal.aborted) {
        this.setStatus(run, node, 'cancelled', 'node.cancelled', {});
      } else {
        node.error = (e as Error).message;
        this.setStatus(run, node, 'failed', 'node.failed', { cap: node.spec.cap, error: node.error });
      }
    } finally {
      this.approvals.delete(key);
      for (const release of releases) release();
      node.claimed = false;
      run.active--;
      this.pump(run);
    }
  }

  /** Change a node's state and record it, atomically. */
  private setStatus(run: PlanRun, node: NodeState, status: NodeStatus, eventType: string, data: object): void {
    node.status = status;
    const t = now();
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE plan_nodes SET status = ?, output = ?, error = ?,
             started_at = COALESCE(?, started_at), finished_at = ?
           WHERE plan_id = ? AND id = ?`,
        )
        .run(
          status,
          node.output === undefined ? null : JSON.stringify(node.output),
          node.error ?? null,
          status === 'running' ? t : null,
          TERMINAL.includes(status) ? t : null,
          run.id,
          node.spec.id,
        );
      this.log.append({ type: eventType, planId: run.id, nodeId: node.spec.id, data });
    })();
  }

  private finish(run: PlanRun): void {
    run.finished = true;
    const nodes = [...run.nodes.values()];
    const status: PlanResult['status'] = run.cancelled
      ? 'cancelled'
      : nodes.some((n) => n.status === 'failed')
        ? 'failed'
        : 'done';
    const result: PlanResult = { id: run.id, status, outputs: {}, errors: {} };
    for (const n of nodes) {
      if (n.status === 'done') result.outputs[n.spec.id] = n.output;
      if (n.error) result.errors[n.spec.id] = n.error;
    }
    this.db.transaction(() => {
      this.db.prepare(`UPDATE plans SET status = ?, finished_at = ? WHERE id = ?`).run(status, now(), run.id);
      this.log.append({
        type: `plan.${status}`,
        planId: run.id,
        data: { nodes: Object.fromEntries(nodes.map((n) => [n.spec.id, n.status])) },
      });
    })();
    this.runs.delete(run.id);
    run.settle(result);
  }
}
