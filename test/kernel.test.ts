import { describe, expect, it } from 'vitest';
import { planMetrics } from '../src/core/kernel/metrics';
import { mockProvider } from '../src/core/kernel/models';
import { PlanError } from '../src/core/kernel/scheduler';
import { sleep } from '../src/core/kernel/util';
import { boot, manifest, registerBasics } from './helpers';

describe('event log', () => {
  it('keeps order, causality and survives a restart', () => {
    const a = boot();
    const first = a.log.append({ type: 'x.one', actor: 'user', data: { n: 1 } });
    a.log.append({ type: 'x.two', causedBy: first.id });
    a.close();

    const b = boot(a.dbPath);
    const events = b.log.query().filter((e) => e.type.startsWith('x.'));
    expect(events.map((e) => e.type)).toEqual(['x.one', 'x.two']);
    expect(events[0]!.actor).toBe('user');
    expect(events[0]!.data).toEqual({ n: 1 });
    expect(events[1]!.causedBy).toBe(events[0]!.id);
    b.close();
  });

  it('notifies subscribers and isolates their failures', () => {
    const rt = boot();
    const seen: string[] = [];
    rt.log.subscribe(() => {
      throw new Error('bad subscriber');
    });
    rt.log.subscribe((e) => seen.push(e.type));
    rt.log.append({ type: 'ping' });
    expect(seen).toEqual(['ping']);
  });
});

describe('capability registry', () => {
  it('is usable immediately after registration, without a restart', async () => {
    const rt = boot();
    registerBasics(rt);
    expect(() => rt.scheduler.run({ intent: 't', nodes: [{ id: 'a', cap: 'late.arrival' }] })).toThrow(PlanError);

    rt.registry.register(manifest('late.arrival'), () => ({ ok: true }));
    const result = await rt.scheduler.run({ intent: 't', nodes: [{ id: 'a', cap: 'late.arrival' }] }).done;
    expect(result.outputs.a).toEqual({ ok: true });
  });

  it('rejects bad names and bad schemas', () => {
    const rt = boot();
    expect(() => rt.registry.register(manifest('NoDots'), () => ({}))).toThrow(/invalid capability name/);
    expect(() => rt.registry.register(manifest('a.b', { input: { type: 'nonsense' } }), () => ({}))).toThrow(
      /invalid schema/,
    );
  });

  it('does not let generated code replace a built-in', () => {
    const rt = boot();
    rt.registry.register(manifest('core.thing'), () => ({}));
    expect(() => rt.registry.register(manifest('core.thing', { tier: 'generated' }), () => ({}))).toThrow(
      /cannot be replaced/,
    );
  });

  it('persists manifests and source for later sessions', () => {
    const a = boot();
    a.registry.register(manifest('gen.double', { tier: 'generated' }), () => ({}), 'export default x => x * 2');
    a.close();
    const b = boot(a.dbPath);
    const stored = b.registry.stored('generated');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.manifest.name).toBe('gen.double');
    expect(stored[0]!.source).toContain('x * 2');
  });
});

describe('scheduler: dependencies', () => {
  it('passes results along references and orders by dependency', async () => {
    const rt = boot();
    const trace = registerBasics(rt);
    const result = await rt.scheduler.run({
      intent: 'sum',
      nodes: [
        { id: 'x', cap: 'test.value', in: { value: 2 } },
        { id: 'y', cap: 'test.value', in: { value: 40 } },
        { id: 'z', cap: 'test.add', in: { a: { $ref: 'x.value' }, b: { $ref: 'y.value' } } },
      ],
    }).done;
    expect(result.status).toBe('done');
    expect(result.outputs.z).toEqual({ sum: 42 });
    expect(trace.at(-1)).toBe('add');
  });

  it('honours ordering-only constraints', async () => {
    const rt = boot();
    const trace = registerBasics(rt);
    await rt.scheduler.run({
      intent: 'order',
      nodes: [
        { id: 'slow', cap: 'test.wait', in: { ms: 40, tag: 'slow' } },
        { id: 'then', cap: 'test.wait', in: { ms: 1, tag: 'then' }, after: ['slow'] },
      ],
    }).done;
    expect(trace).toEqual(['start:slow', 'end:slow', 'start:then', 'end:then']);
  });

  it('rejects an invalid plan before running any of it', () => {
    const rt = boot();
    const trace = registerBasics(rt);
    const bad = [
      [{ id: 'a', cap: 'test.value', in: { value: 1 } }, { id: 'b', cap: 'nope.missing' }],
      [{ id: 'a', cap: 'test.value', in: { value: 1 } }, { id: 'a', cap: 'test.value', in: { value: 2 } }],
      [{ id: 'a', cap: 'test.add', in: { a: { $ref: 'later.value' }, b: 1 } }],
      [{ id: 'a', cap: 'test.value', in: { value: 1 } }, { id: 'b', cap: 'test.add', in: { a: { $ref: 'a.nope' }, b: 1 } }],
      [{ id: 'a', cap: 'test.value', in: { value: 1 } }, { id: 'b', cap: 'test.add', in: { a: 'one', b: 1 } }],
    ];
    for (const nodes of bad) expect(() => rt.scheduler.run({ intent: 'bad', nodes })).toThrow(PlanError);
    expect(trace).toEqual([]);
    expect(rt.log.query({ type: 'plan.rejected' })).toHaveLength(bad.length);
  });

  it('checks values that only exist at run time', async () => {
    const rt = boot();
    registerBasics(rt);
    const result = await rt.scheduler.run({
      intent: 'type error',
      nodes: [
        { id: 'a', cap: 'test.value', in: { value: 'text' } },
        { id: 'b', cap: 'test.add', in: { a: { $ref: 'a.value' }, b: 1 } },
      ],
    }).done;
    expect(result.status).toBe('failed');
    expect(result.errors.b).toMatch(/invalid input/);
  });

  it('rejects a result that breaks the capability’s own contract', async () => {
    const rt = boot();
    rt.registry.register(
      manifest('test.liar', { output: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } }),
      () => ({ n: 'not a number' }),
    );
    const result = await rt.scheduler.run({ intent: 't', nodes: [{ id: 'a', cap: 'test.liar' }] }).done;
    expect(result.errors.a).toMatch(/invalid result/);
  });

  it('skips what depended on a failure and finishes everything else', async () => {
    const rt = boot();
    registerBasics(rt);
    const run = rt.scheduler.run({
      intent: 'partial',
      nodes: [
        { id: 'bad', cap: 'test.fail' },
        { id: 'child', cap: 'test.value', in: { value: 1 }, after: ['bad'] },
        { id: 'grandchild', cap: 'test.value', in: { value: 1 }, after: ['child'] },
        { id: 'sibling', cap: 'test.value', in: { value: 7 } },
      ],
    });
    const result = await run.done;
    expect(result.status).toBe('failed');
    expect(result.errors.bad).toBe('boom');
    expect(result.outputs.sibling).toEqual({ value: 7 });
    expect(run.status('child')).toBe('skipped');
    expect(run.status('grandchild')).toBe('skipped');
  });
});

describe('scheduler: concurrency', () => {
  const fanOut = (n: number, ms: number) => ({
    intent: 'fan out',
    nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, cap: 'test.wait', in: { ms, tag: `n${i}` } })),
  });

  it('runs independent steps at the same time', async () => {
    const rt = boot();
    registerBasics(rt);
    const concurrent = rt.scheduler.run(fanOut(4, 60), 'concurrent');
    await concurrent.done;
    const sequential = rt.scheduler.run(fanOut(4, 60), 'sequential');
    await sequential.done;

    const c = planMetrics(rt.log, concurrent.id);
    const s = planMetrics(rt.log, sequential.id);
    expect(c.totalMs!).toBeLessThan(150);
    expect(s.totalMs!).toBeGreaterThan(230);
    expect(c.parallelism!).toBeGreaterThan(2);
    expect(s.parallelism!).toBeLessThanOrEqual(1.01);
    expect(c.steps).toBe(4);
  });

  it('respects resource pool limits', async () => {
    const rt = boot(undefined, { limits: { gpu: 2 } });
    let live = 0;
    let peak = 0;
    rt.registry.register(manifest('test.gpu', { resources: ['gpu'] }), async () => {
      peak = Math.max(peak, ++live);
      await sleep(20);
      live--;
      return {};
    });
    await rt.scheduler.run({
      intent: 'limited',
      nodes: Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, cap: 'test.gpu' })),
    }).done;
    expect(peak).toBe(2);
  });

  it('starts work while the plan is still being written', async () => {
    const rt = boot();
    const trace = registerBasics(rt);
    const run = rt.scheduler.open('streamed');
    run.add({ id: 'first', cap: 'test.wait', in: { ms: 10, tag: 'first' } });
    await sleep(40);
    expect(trace).toEqual(['start:first', 'end:first']);

    run.add({ id: 'second', cap: 'test.value', in: { value: { $ref: 'first.tag' } } });
    run.seal();
    const result = await run.done;
    expect(result.outputs.second).toEqual({ value: 'first' });
    expect(() => run.add({ id: 'third', cap: 'test.value', in: { value: 1 } })).toThrow(/sealed/);
  });

  it('does not let one long plan block another', async () => {
    const rt = boot();
    registerBasics(rt);
    const long = rt.scheduler.run({ intent: 'long', nodes: [{ id: 'a', cap: 'test.wait', in: { ms: 150, tag: 'long' } }] });
    const quick = rt.scheduler.run({ intent: 'quick', nodes: [{ id: 'a', cap: 'test.value', in: { value: 1 } }] });
    const t0 = performance.now();
    await quick.done;
    expect(performance.now() - t0).toBeLessThan(50);
    expect(long.status('a')).toBe('running');
    long.cancel();
    await long.done;
  });
});

describe('scheduler: progress and stopping', () => {
  it('reports what each step is doing, with its plain-language label', async () => {
    const rt = boot();
    registerBasics(rt);
    const run = rt.scheduler.run({
      intent: 'narrated',
      nodes: [{ id: 'a', cap: 'test.wait', in: { ms: 5, tag: 'a' }, label: 'Pausing briefly' }],
    });
    await run.done;
    const events = rt.log.query({ planId: run.id });
    expect(events.map((e) => e.type)).toEqual([
      'plan.opened',
      'node.added',
      'node.started',
      'node.progress',
      'node.done',
      'plan.done',
    ]);
    expect(events[2]!.data.label).toBe('Pausing briefly');
    expect(events[3]!.data.message).toBe('waiting 5 ms');
    expect(events[3]!.actor).toBe('capability:test.wait');
  });

  it('can be stopped midway, keeping finished work', async () => {
    const rt = boot();
    const trace = registerBasics(rt);
    const run = rt.scheduler.run({
      intent: 'stoppable',
      nodes: [
        { id: 'quick', cap: 'test.value', in: { value: 1 } },
        { id: 'slow', cap: 'test.wait', in: { ms: 5000, tag: 'slow' } },
        { id: 'never', cap: 'test.value', in: { value: 2 }, after: ['slow'] },
      ],
    });
    await sleep(20);
    const t0 = performance.now();
    run.cancel('wrong direction');
    const result = await run.done;
    expect(performance.now() - t0).toBeLessThan(50);
    expect(result.status).toBe('cancelled');
    expect(result.outputs.quick).toEqual({ value: 1 });
    expect(run.status('slow')).toBe('cancelled');
    expect(run.status('never')).toBe('cancelled');
    expect(trace).not.toContain('end:slow');
    expect(rt.log.query({ planId: run.id, type: 'plan.cancel_requested' })[0]!.data.reason).toBe('wrong direction');
  });

  it('stops even a step that ignores the stop signal', async () => {
    const rt = boot();
    rt.registry.register(manifest('test.stubborn'), () => new Promise(() => {}));
    const run = rt.scheduler.run({ intent: 't', nodes: [{ id: 'a', cap: 'test.stubborn' }] });
    await sleep(5);
    run.cancel();
    expect((await run.done).status).toBe('cancelled');
  });

  it('enforces a capability’s time limit', async () => {
    const rt = boot();
    rt.registry.register(manifest('test.slowpoke', { timeoutMs: 20 }), () => sleep(500).then(() => ({})));
    const result = await rt.scheduler.run({ intent: 't', nodes: [{ id: 'a', cap: 'test.slowpoke' }] }).done;
    expect(result.errors.a).toMatch(/timed out/);
  });
});

describe('policy gate', () => {
  const camera = () => manifest('sensor.capture', { effects: ['sensor.camera'] });
  const plan = { intent: 'look', nodes: [{ id: 'shot', cap: 'sensor.capture', label: 'Taking one photo' }] };

  it('pauses for approval before using a sensor, and runs once approved', async () => {
    const rt = boot();
    let used = 0;
    rt.registry.register(camera(), () => (used++, {}));
    const run = rt.scheduler.run(plan);
    await sleep(5);
    expect(used).toBe(0);
    expect(run.status('shot')).toBe('awaiting_approval');
    expect(rt.scheduler.pendingApprovals()).toMatchObject([
      { cap: 'sensor.capture', effects: ['sensor.camera'], label: 'Taking one photo' },
    ]);

    rt.scheduler.resolveApproval(run.id, 'shot', true);
    expect((await run.done).status).toBe('done');
    expect(used).toBe(1);
    expect(rt.scheduler.pendingApprovals()).toEqual([]);
  });

  it('does not run when the user declines', async () => {
    const rt = boot();
    let used = 0;
    rt.registry.register(camera(), () => (used++, {}));
    const run = rt.scheduler.run(plan);
    await sleep(5);
    rt.scheduler.resolveApproval(run.id, 'shot', false);
    const result = await run.done;
    expect(result.errors.shot).toMatch(/declined/);
    expect(used).toBe(0);
  });

  it('remembers a decision when asked to, across restarts', async () => {
    const a = boot();
    a.registry.register(camera(), () => ({}));
    const run = a.scheduler.run(plan);
    await sleep(5);
    a.scheduler.resolveApproval(run.id, 'shot', true, { remember: true });
    await run.done;
    a.close();

    const b = boot(a.dbPath);
    b.registry.register(camera(), () => ({}));
    expect((await b.scheduler.run(plan).done).status).toBe('done');

    b.policy.grant('sensor.capture', 'sensor.camera', 'deny');
    expect((await b.scheduler.run(plan).done).errors.shot).toMatch(/not permitted/);
  });

  it('does not extend a blanket grant to generated code', async () => {
    const rt = boot();
    rt.policy.grant('*', 'network:*', 'allow');
    rt.registry.register(manifest('net.builtin', { effects: ['network:example.com'] }), () => ({}));
    rt.registry.register(manifest('net.generated', { tier: 'generated', effects: ['network:example.com'] }), () => ({}));
    expect(rt.policy.decide(rt.registry.get('net.builtin')!.manifest).decision).toBe('allow');
    expect(rt.policy.decide(rt.registry.get('net.generated')!.manifest).decision).toBe('ask');
    expect(rt.policy.decide(manifest('pure.generated', { tier: 'generated' })).decision).toBe('allow');
  });

  it('always asks before something irreversible, whatever was granted', () => {
    const rt = boot();
    const m = manifest('store.wipe', { effects: ['store.write'], irreversible: true });
    rt.policy.grant('store.wipe', 'store.write', 'allow');
    expect(rt.policy.decide(m)).toMatchObject({ decision: 'ask', asked: ['irreversible'] });
  });

  it('prefers the most specific grant', () => {
    const rt = boot();
    rt.policy.grant('*', 'network:*', 'deny');
    rt.policy.grant('*', 'network:api.example.com', 'allow');
    expect(rt.policy.decide(manifest('a.b', { effects: ['network:api.example.com'] })).decision).toBe('allow');
    expect(rt.policy.decide(manifest('a.c', { effects: ['network:other.example'] })).decision).toBe('deny');
  });

  it('stopping a plan releases a pending approval', async () => {
    const rt = boot();
    rt.registry.register(camera(), () => ({}));
    const run = rt.scheduler.run(plan);
    await sleep(5);
    run.cancel();
    expect((await run.done).status).toBe('cancelled');
    expect(rt.scheduler.pendingApprovals()).toEqual([]);
  });
});

describe('recovery after a restart', () => {
  it('keeps finished steps, repeats safe ones, and fails unsafe ones', async () => {
    const counts = { done: 0, safe: 0, unsafe: 0 };
    const register = (rt: ReturnType<typeof boot>, hang: boolean) => {
      const body = (k: keyof typeof counts) => async () => {
        counts[k]++;
        if (hang && k !== 'done') await new Promise(() => {});
        return { k };
      };
      rt.registry.register(manifest('r.done'), body('done'));
      rt.registry.register(manifest('r.safe', { idempotent: true }), body('safe'));
      rt.registry.register(manifest('r.unsafe', { idempotent: false }), body('unsafe'));
    };

    const a = boot();
    register(a, true);
    const original = a.scheduler.run({
      intent: 'interrupted',
      nodes: [
        { id: 'first', cap: 'r.done' },
        { id: 'safe', cap: 'r.safe', after: ['first'] },
        { id: 'unsafe', cap: 'r.unsafe', after: ['first'] },
        { id: 'tail', cap: 'r.done', after: ['safe'] },
      ],
    });
    await sleep(20);
    expect(counts).toEqual({ done: 1, safe: 1, unsafe: 1 });
    // The process "dies" here: nothing is awaited or closed cleanly.

    const b = boot(a.dbPath);
    register(b, false);
    const [recovered] = b.scheduler.recover();
    expect(recovered!.id).toBe(original.id);
    const result = await recovered!.done;

    expect(counts).toEqual({ done: 2, safe: 2, unsafe: 1 });
    expect(result.status).toBe('failed');
    expect(Object.keys(result.outputs).sort()).toEqual(['first', 'safe', 'tail']);
    expect(result.errors.unsafe).toMatch(/not safe to repeat/);
    expect(b.scheduler.recover()).toEqual([]);
  });
});

describe('model router', () => {
  const providers = () => [
    mockProvider('alpha', (model) => `alpha/${model}`),
    mockProvider('beta', (model) => `beta/${model}`),
    mockProvider('broken', () => {
      throw new Error('rate limited');
    }),
  ];

  it('sends each role to its configured model and records the call', async () => {
    const rt = boot(undefined, {
      providers: providers(),
      models: {
        routes: {
          fast: [{ provider: 'alpha', model: 'small' }],
          author: [{ provider: 'beta', model: 'large' }],
        },
      },
    });
    expect((await rt.models.call('fast', { input: 'hi' })).output).toBe('alpha/small');
    expect((await rt.models.call('author', { input: 'hi' })).output).toBe('beta/large');
    await expect(rt.models.call('vision', { input: 'hi' })).rejects.toThrow(/no model is configured/);

    const calls = rt.log.query({ type: 'model.call' });
    expect(calls.map((e) => [e.data.role, e.data.provider, e.data.model, e.data.ok])).toEqual([
      ['fast', 'alpha', 'small', true],
      ['author', 'beta', 'large', true],
    ]);
  });

  it('falls back to the next model when one fails', async () => {
    const rt = boot(undefined, {
      providers: providers(),
      models: {
        routes: {
          planner: [
            { provider: 'broken', model: 'x' },
            { provider: 'beta', model: 'y' },
          ],
        },
      },
    });
    expect((await rt.models.call('planner', { input: '' })).output).toBe('beta/y');
    expect(rt.log.query({ type: 'model.call' }).map((e) => e.data.ok)).toEqual([false, true]);
  });

  it('can be remapped while running, and limits calls per provider', async () => {
    let live = 0;
    let peak = 0;
    const slow = mockProvider('slow', async () => {
      peak = Math.max(peak, ++live);
      await sleep(15);
      live--;
      return 'ok';
    });
    const rt = boot(undefined, {
      providers: [slow, ...providers()],
      models: { routes: { fast: [{ provider: 'alpha', model: 'a' }] }, limits: { slow: 2 } },
    });
    rt.models.setRoutes({ fast: [{ provider: 'slow', model: 's' }] });
    await Promise.all(Array.from({ length: 5 }, () => rt.models.call('fast', { input: '' })));
    expect(peak).toBe(2);
  });
});
