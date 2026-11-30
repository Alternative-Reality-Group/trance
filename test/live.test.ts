import { describe, expect, it } from 'vitest';
import { loadGenerated, registerAuthoring } from '../src/core/capabilities/authoring';
import { registerCore } from '../src/core/capabilities/core';
import { type TextInput, mockProvider } from '../src/core/kernel/models';
import { runSandboxed } from '../src/core/kernel/sandbox';
import { surfaceMessages, surfaceStyles } from '../src/core/kernel/surfaces';
import { sleep } from '../src/core/kernel/util';
import { Session } from '../src/core/session';
import { boot, manifest, tempDb } from './helpers';

const schema = (props: Record<string, unknown>, required = Object.keys(props)) => ({
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
});

function env(author: unknown[] = [], dbPath = tempDb()) {
  const provider = mockProvider('mock', (_m, _role, req) => {
    const input = req.input as TextInput;
    const next = input.system?.startsWith('You write a new capability') ? author.shift() : { reply: 'Done.', nodes: [] };
    return typeof next === 'string' ? next : JSON.stringify(next);
  });
  const route = [{ provider: 'mock', model: 'm' }];
  const rt = boot(dbPath, { providers: [provider], models: { routes: { planner: route, author: route } } });
  registerCore(rt);
  registerAuthoring(rt);
  loadGenerated(rt);
  return { rt, session: new Session(rt) };
}

async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(20);
  }
}

const card = (text: string) => [
  { id: 'root', component: 'Card', child: 't' },
  { id: 't', component: 'Text', text },
];

describe('surface styles', () => {
  it('stores panel and component styles and keeps them out of A2UI', () => {
    const { rt } = env();
    rt.surfaces.show({
      surfaceId: 'caps',
      components: [{ ...card('hi')[0]!, style: { background: '#1f8a4c', color: 'white' } }, card('hi')[1]!],
      style: { background: 'seagreen' },
    });
    const s = rt.surfaces.get('caps')!;
    expect(s.style).toEqual({ background: 'seagreen' });
    expect(surfaceStyles(s)).toEqual({ panel: { background: 'seagreen' }, components: { root: { background: '#1f8a4c', color: 'white' } } });
    expect(JSON.stringify(surfaceMessages(s))).not.toContain('style');
    // A later patch without style keeps it.
    rt.surfaces.show({ surfaceId: 'caps', title: 'Renamed' });
    expect(rt.surfaces.get('caps')!.style).toEqual({ background: 'seagreen' });
  });

  it('refuses unknown properties and values that could carry more CSS', () => {
    const { rt } = env();
    expect(() => rt.surfaces.show({ surfaceId: 'a', components: card('x'), style: { position: 'fixed' } })).toThrow(/not a style property/);
    expect(() => rt.surfaces.show({ surfaceId: 'a', components: card('x'), style: { background: 'red; top: 0' } })).toThrow(/not an allowed value/);
    expect(() => rt.surfaces.show({ surfaceId: 'a', components: card('x'), style: { background: 'url(https://x.example/a.png)' } })).toThrow(/not an allowed value/);
  });

  it('accepts tabs and checks what they point to', () => {
    const { rt } = env();
    const tabs = (child: string) => [
      { id: 'root', component: 'Tabs', tabs: [{ title: 'One', child: 'a' }, { title: 'Two', child }] },
      { id: 'a', component: 'Text', text: 'first' },
      { id: 'b', component: 'Text', text: 'second' },
    ];
    expect(() => rt.surfaces.show({ surfaceId: 't', components: tabs('missing') })).toThrow(/"missing", which does not exist/);
    expect(rt.surfaces.show({ surfaceId: 't', components: tabs('b') }).components).toHaveLength(3);
  });
});

describe('counter', () => {
  it('a button bound to surface.add_to_number counts presses with no model involved', async () => {
    const { rt, session } = env();
    rt.surfaces.show({
      surfaceId: 'counter',
      components: [
        { id: 'root', component: 'Column', children: ['n', 'b'] },
        { id: 'n', component: 'Text', text: { path: '/count' } },
        { id: 'b', component: 'Button', child: 'bt', action: { event: { name: 'surface.add_to_number', context: { surfaceId: 'counter', path: '/count' } } } },
        { id: 'bt', component: 'Text', text: 'Add one' },
      ],
    });
    for (let i = 0; i < 3; i++) {
      session.action('surface.add_to_number', { surfaceId: 'counter', path: '/count' });
      await until(() => rt.surfaces.get('counter')!.data.count === i + 1);
    }
    expect(rt.log.query({ type: 'model.call' })).toHaveLength(0);
  });
});

describe('sandbox runtime calls', () => {
  it('exposes granted calls as host.<ns>.<fn> and passes errors back', async () => {
    const calls = { 'ui.get': (id: string) => ({ id }), 'ui.fail': () => { throw new Error('nope'); } };
    const ok = await runSandboxed('function run() { return host.ui.get("x"); }', {}, { grants: { calls } });
    expect(ok.output).toEqual({ id: 'x' });
    await expect(runSandboxed('function run() { return host.ui.fail(); }', {}, { grants: { calls } })).rejects.toThrow('nope');
    const none = await runSandboxed('function run() { return { ui: typeof host.ui }; }', {});
    expect(none.output).toEqual({ ui: 'undefined' });
  });
});

/** A generated capability that draws the capability list onto a surface: what "a live list" needs. */
const listDraft = {
  description: 'Draws the current list of capabilities onto a surface. Returns how many there are.',
  input: schema({ surfaceId: { type: 'string' } }),
  output: schema({ count: { type: 'number' } }),
  hosts: [],
  store: false,
  ui: true,
  registry: true,
  idempotent: true,
  code: `function run(input) {
    const caps = host.capabilities.list();
    host.ui.show({
      surfaceId: input.surfaceId,
      title: 'Capabilities',
      style: { background: '#d9f2e3' },
      components: [
        { id: 'root', component: 'List', children: { componentId: 'item', path: '/caps' } },
        { id: 'item', component: 'Text', text: { path: 'name' } },
      ],
      data: { caps: caps.map((c) => ({ name: c.name })) },
    });
    return { count: caps.length };
  }`,
  tests: [
    { name: 'draws', input: { surfaceId: 'caps' }, check: 'output.count > 3' },
    { name: 'another surface', input: { surfaceId: 'other' }, check: 'typeof output.count === "number"' },
  ],
};

describe('generated capabilities that work on the environment itself', () => {
  it('are built and tested against a scratch screen, then change the real one', async () => {
    const { rt } = env([listDraft]);
    const run = rt.scheduler.run({ intent: 'x', nodes: [{ id: 'make', cap: 'capability.create', in: { name: 'caps.draw', purpose: 'draw caps' } }] });
    expect((await run.done).status).toBe('done');
    // Tests drew on a private copy: nothing reached the real screen.
    expect(rt.surfaces.list()).toEqual([]);
    const cap = rt.registry.get('caps.draw')!;
    expect(cap.manifest.effects).toEqual(['ui.write', 'registry.read']);
    // Screen and registry access are allowed without asking; the network still asks.
    expect(rt.policy.decide(cap.manifest).decision).toBe('allow');

    const draw = rt.scheduler.run({ intent: 'y', nodes: [{ id: 'd', cap: 'caps.draw', in: { surfaceId: 'caps' } }] });
    expect((await draw.done).status).toBe('done');
    const s = rt.surfaces.get('caps')!;
    expect(s.style).toEqual({ background: '#d9f2e3' });
    expect((s.data.caps as any[]).map((c) => c.name)).toContain('caps.draw');
  });

  it('survive a restart with their grants', async () => {
    const dbPath = tempDb();
    const first = env([listDraft], dbPath);
    await first.rt.scheduler.run({ intent: 'x', nodes: [{ id: 'm', cap: 'capability.create', in: { name: 'caps.draw', purpose: 'p' } }] }).done;
    first.rt.close();
    const second = env([], dbPath);
    const r = await second.rt.scheduler.run({ intent: 'y', nodes: [{ id: 'd', cap: 'caps.draw', in: { surfaceId: 'caps' } }] }).done;
    expect(r.status).toBe('done');
    expect(second.rt.surfaces.get('caps')).toBeDefined();
  });
});

describe('triggers', () => {
  it('keep a surface live: the capability list redraws when a capability is added or removed', async () => {
    const { rt } = env([listDraft]);
    rt.startTriggers();
    await rt.scheduler.run({ intent: 'x', nodes: [{ id: 'm', cap: 'capability.create', in: { name: 'caps.draw', purpose: 'p' } }] }).done;
    await rt.scheduler.run({
      intent: 'live',
      nodes: [{ id: 't', cap: 'trigger.create', in: { cap: 'caps.draw', input: { surfaceId: 'caps' }, on: ['capability.registered', 'capability.removed'] } }],
    }).done;
    const names = () => ((rt.surfaces.get('caps')?.data.caps as any[]) ?? []).map((c) => c.name);
    // It runs once straight away.
    await until(() => names().includes('caps.draw'));

    rt.registry.register(manifest('extra.thing', { tier: 'generated' }), () => ({}), '{}');
    await until(() => names().includes('extra.thing'));
    rt.registry.unregister('extra.thing');
    await until(() => !names().includes('extra.thing'));

    // Automatic runs are marked so the interface can keep them quiet.
    expect(rt.log.query({ type: 'plan.opened' }).some((e) => e.data.background)).toBe(true);
    rt.close();
  });

  it('collapse bursts of events into few runs', async () => {
    const { rt } = env();
    let runs = 0;
    rt.registry.register(manifest('count.runs'), async () => (runs++, await sleep(50), {}));
    rt.startTriggers();
    rt.triggers.create({ cap: 'count.runs', input: {}, on: ['fact.added'] });
    await until(() => runs === 1);
    for (let i = 0; i < 20; i++) rt.facts.add('asserted', `fact ${i}`);
    await sleep(500);
    expect(runs).toBeGreaterThanOrEqual(2);
    expect(runs).toBeLessThanOrEqual(3);
    rt.close();
  });

  it('refuse to listen to their own output, and go when their capability goes', () => {
    const { rt } = env();
    rt.registry.register(manifest('some.cap', { tier: 'generated' }), () => ({}), '{}');
    expect(() => rt.triggers.create({ cap: 'some.cap', input: {}, on: ['surface.updated'] })).toThrow(/loop/);
    expect(() => rt.triggers.create({ cap: 'some.cap', input: {}, on: ['*'] })).toThrow();
    expect(() => rt.triggers.create({ cap: 'some.cap', input: {}, on: [], everyMs: 10 })).toThrow(/at least/);
    rt.triggers.create({ cap: 'some.cap', input: {}, on: ['capability.*'] });
    expect(rt.triggers.list()).toHaveLength(1);
    rt.registry.unregister('some.cap');
    expect(rt.triggers.list()).toHaveLength(0);
  });

  it('come back after a restart', async () => {
    const dbPath = tempDb();
    const first = env([], dbPath);
    first.rt.triggers.create({ id: 'keep', cap: 'surface.add_to_number', input: { surfaceId: 's', path: '/n' }, on: [], everyMs: 1000 });
    first.rt.close();
    const second = env([], dbPath);
    second.rt.surfaces.show({ surfaceId: 's', components: card('x') });
    second.rt.startTriggers();
    await until(() => second.rt.surfaces.get('s')!.data.n === 1);
    second.rt.close();
  });
});
