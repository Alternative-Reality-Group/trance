import { describe, expect, it } from 'vitest';
import { loadGenerated, registerAuthoring } from '../src/core/capabilities/authoring';
import { registerCore } from '../src/core/capabilities/core';
import { mockProvider } from '../src/core/kernel/models';
import type { TextInput } from '../src/core/kernel/models';
import { guardedFetch, isPrivateAddress, runSandboxed } from '../src/core/kernel/sandbox';
import { sleep } from '../src/core/kernel/util';
import { Session } from '../src/core/session';
import { boot, tempDb } from './helpers';

const schema = (props: Record<string, unknown>) => ({
  type: 'object',
  properties: props,
  required: Object.keys(props),
  additionalProperties: false,
});

/** A correct capability as the authoring model would return it. */
const goodDraft = {
  description: 'Adds a percentage to an amount. Returns the total.',
  input: schema({ amount: { type: 'number' }, percent: { type: 'number' } }),
  output: schema({ total: { type: 'number' } }),
  hosts: [],
  store: false,
  idempotent: true,
  code: 'async function run(input) { return { total: input.amount * (1 + input.percent / 100) }; }',
  tests: [
    { name: 'ten percent', input: { amount: 200, percent: 10 }, expect: { total: 220 } },
    { name: 'zero', input: { amount: 5, percent: 0 }, check: 'output.total === input.amount' },
  ],
};

function scripted(author: unknown[], planner: unknown[] = [], dbPath = tempDb()) {
  const calls: Array<{ role: string; prompt: string }> = [];
  const provider = mockProvider('mock', (_m, role, req) => {
    const input = req.input as TextInput;
    calls.push({ role, prompt: input.prompt });
    const queue = input.system?.startsWith('You write a new capability') ? author : planner;
    const next = queue.shift();
    return typeof next === 'string' ? next : JSON.stringify(next ?? { reply: 'Done.', nodes: [] });
  });
  const route = [{ provider: 'mock', model: 'm' }];
  const rt = boot(dbPath, { providers: [provider], models: { routes: { planner: route, author: route } } });
  registerCore(rt);
  registerAuthoring(rt);
  loadGenerated(rt);
  return { rt, session: new Session(rt), calls };
}

const createPlan = (name: string) => ({
  intent: 'extend',
  nodes: [{ id: 'make', cap: 'capability.create', in: { name, purpose: 'Add a percentage to an amount.' } }],
});

describe('sandbox', () => {
  it('runs code and returns its result', async () => {
    const { output, logs } = await runSandboxed(
      'async function run(i) { console.log("hi", i); return { doubled: i.n * 2 }; }',
      { n: 21 },
    );
    expect(output).toEqual({ doubled: 42 });
    expect(logs).toEqual(['hi {"n":21}']);
  });

  it('has no way to reach the host machine', async () => {
    const probe = `async function run() { return {
      process: typeof process, require: typeof require, fetch: typeof fetch, setTimeout: typeof setTimeout,
      hostFetch: typeof host.fetch, hostStore: typeof host.store, globals: Object.keys(globalThis).filter((k) => !k.startsWith('__')) }; }`;
    const { output } = (await runSandboxed(probe, {})) as { output: any };
    expect(output).toMatchObject({
      process: 'undefined',
      require: 'undefined',
      fetch: 'undefined',
      setTimeout: 'undefined',
      hostFetch: 'undefined',
      hostStore: 'undefined',
    });
  });

  it('stops runaway code and reports thrown errors', async () => {
    await expect(runSandboxed('function run() { while (true) {} }', {}, { timeoutMs: 300 })).rejects.toThrow(/too long/);
    await expect(runSandboxed('function run() { throw new Error("bad input"); }', {})).rejects.toThrow('bad input');
    await expect(runSandboxed('const x = 1;', {})).rejects.toThrow(/does not define a function named run/);
    await expect(runSandboxed('function run() { const a = []; while (true) a.push(new Array(1e6).fill(1)); }', {})).rejects.toThrow();
    // Filling 64 MB takes several seconds on a slow machine.
  }, 20_000);

  it('gives storage only when granted, and only through the grant', async () => {
    const kept = new Map<string, unknown>();
    const code = 'async function run(i) { const n = (host.store.get("n") ?? 0) + i.by; host.store.set("n", n); return { n }; }';
    const grants = { store: { get: (k: string) => kept.get(k) ?? null, set: (k: string, v: unknown) => void kept.set(k, v) } };
    await runSandboxed(code, { by: 2 }, { grants });
    expect((await runSandboxed(code, { by: 3 }, { grants })).output).toEqual({ n: 5 });
    await expect(runSandboxed(code, { by: 1 })).rejects.toThrow();
  });

  it('refuses network requests outside the declared, public, HTTPS hosts', async () => {
    const allowed = ['api.example.org'];
    await expect(guardedFetch(allowed, 'https://other.example.org/x')).rejects.toThrow(/not declared access/);
    await expect(guardedFetch(allowed, 'http://api.example.org/x')).rejects.toThrow(/only https/);
    await expect(guardedFetch(allowed, 'https://user:pw@api.example.org/')).rejects.toThrow(/credentials/);
    await expect(guardedFetch(['127.0.0.1'], 'https://127.0.0.1/')).rejects.toThrow(/numeric/);
    await expect(guardedFetch(['localhost'], 'https://localhost/')).rejects.toThrow(/not a public address/);
    await expect(guardedFetch(allowed, 'https://api.example.org/', { method: 'DELETE' })).rejects.toThrow();
    // From inside the sandbox the same refusal arrives as an ordinary error.
    const code = 'async function run() { const r = await host.fetch("https://evil.example.net/"); return { s: r.status }; }';
    await expect(runSandboxed(code, {}, { grants: { hosts: allowed } })).rejects.toThrow(/not declared access/);
  });

  it('refuses non-standard ports, and knows which addresses are private', async () => {
    await expect(guardedFetch(['api.example.org'], 'https://api.example.org:8443/')).rejects.toThrow(/standard https port/);
    await expect(guardedFetch(['app.localhost'], 'https://app.localhost/')).rejects.toThrow(/not a public address/);
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0',
      '198.18.0.1', '224.0.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe('creating a capability', () => {
  it('writes, tests and registers it, then uses it in the same session', async () => {
    const { rt } = scripted([goodDraft]);
    const made = await rt.scheduler.run(createPlan('money.add_percent')).done;
    expect(made.status).toBe('done');
    expect(made.outputs.make).toMatchObject({ name: 'money.add_percent', created: true, tests: 2, attempts: 1 });

    const manifest = rt.registry.get('money.add_percent')!.manifest;
    expect(manifest).toMatchObject({ tier: 'generated', effects: [], version: 1 });

    const used = await rt.scheduler.run({
      intent: 'use it',
      nodes: [{ id: 'calc', cap: 'money.add_percent', in: { amount: 50, percent: 20 } }],
    }).done;
    expect(used.outputs.calc).toEqual({ total: 60 });

    const progress = rt.log.query({ planId: made.id, type: 'node.progress' }).map((e) => e.data.message);
    expect(progress).toEqual([
      'Designing and writing the code',
      'Test 1 of 2 (ten percent): running',
      'Test 1 of 2 (ten percent): passed',
      'Test 2 of 2 (zero): running',
      'Test 2 of 2 (zero): passed',
      'Registered and ready to use',
    ]);
    expect(rt.registry.list().some((m) => m.name.startsWith('draft.'))).toBe(false);
  });

  it('is still there, and still works, after a restart', async () => {
    const a = scripted([goodDraft]);
    await a.rt.scheduler.run(createPlan('money.add_percent')).done;
    a.rt.close();

    const b = scripted([], [], a.rt.dbPath);
    expect(b.rt.registry.get('money.add_percent')?.manifest.tier).toBe('generated');
    const used = await b.rt.scheduler.run({
      intent: 'after restart',
      nodes: [{ id: 'calc', cap: 'money.add_percent', in: { amount: 10, percent: 50 } }],
    }).done;
    expect(used.outputs.calc).toEqual({ total: 15 });
    expect(b.calls).toEqual([]);
  });

  it('sends a failing draft back with the reason, and registers nothing until tests pass', async () => {
    const wrong = { ...goodDraft, code: 'async function run(input) { return { total: input.amount + input.percent }; }' };
    const { rt, calls } = scripted([wrong, goodDraft]);
    const made = await rt.scheduler.run(createPlan('money.add_percent')).done;
    expect(made.outputs.make).toMatchObject({ attempts: 2 });
    expect(calls[1]!.prompt).toMatch(/expected total = 220 but got 210/);
    expect(rt.log.query({ type: 'capability.rejected' })).toHaveLength(1);
  });

  it('catches every kind of bad draft', async () => {
    const bad: Array<[unknown, RegExp]> = [
      ['not json', /not valid JSON/],
      [{ ...goodDraft, tests: [goodDraft.tests[0]] }, /2 to 4 tests/],
      [{ ...goodDraft, tests: [{ name: 'a', input: {} }, { name: 'b', input: {} }] }, /neither "expect" nor "check"/],
      [{ ...goodDraft, code: 'const x = 1;' }, /must define function run/],
      [{ ...goodDraft, hosts: ['https://x.org/path'] }, /not a plain host name/],
      [{ ...goodDraft, code: 'async function run() { return { total: "a lot" }; }' }, /does not match the output schema/],
      [{ ...goodDraft, code: 'async function run() { return { total: 220, extra: 1 }; }' }, /does not match the output schema/],
      [{ ...goodDraft, tests: [{ name: 'x', input: { amount: 'ten' }, expect: {} }, goodDraft.tests[1]] }, /input does not match/],
      [{ ...goodDraft, code: 'async function run() { while (true) {} }' }, /code failed/],
    ];
    for (const [draft, reason] of bad) {
      const { rt, calls } = scripted([draft, goodDraft]);
      await rt.scheduler.run(createPlan('money.add_percent')).done;
      expect(calls[1]!.prompt).toMatch(reason);
    }
  }, 60_000);

  it('gives up cleanly after three failed attempts', async () => {
    const wrong = { ...goodDraft, code: 'async function run() { return { total: 1 }; }' };
    const { rt, calls } = scripted([wrong, wrong, wrong]);
    const made = await rt.scheduler.run(createPlan('money.add_percent')).done;
    expect(made.status).toBe('failed');
    expect(made.errors.make).toMatch(/could not produce a working version in 3 attempts/);
    expect(calls).toHaveLength(3);
    expect(rt.registry.get('money.add_percent')).toBeUndefined();
  });

  it('stops at once when the author says it cannot be built', async () => {
    const { rt, calls } = scripted([{ impossible: 'It needs a paid account.' }]);
    const made = await rt.scheduler.run(createPlan('bank.balance')).done;
    expect(made.errors.make).toMatch(/cannot be built here: It needs a paid account/);
    expect(calls).toHaveLength(1);
  });

  it('cannot replace a built-in, and can be removed', async () => {
    const { rt } = scripted([goodDraft, goodDraft]);
    expect((await rt.scheduler.run(createPlan('speech.say')).done).errors.make).toMatch(/built in/);
    await rt.scheduler.run(createPlan('money.add_percent')).done;
    const remove = (name: string) =>
      rt.scheduler.run({ intent: 'remove', nodes: [{ id: 'rm', cap: 'capability.remove', in: { name } }] }).done;
    expect((await remove('speech.say')).errors.rm).toMatch(/built in/);
    expect((await remove('money.add_percent')).status).toBe('done');
    expect(rt.registry.get('money.add_percent')).toBeUndefined();
    expect(rt.registry.stored('generated')).toEqual([]);
  });

  it('needs approval before a generated capability first reaches the network', async () => {
    const networked = {
      ...goodDraft,
      hosts: ['api.example.org'],
      // The tests never call the network, so they pass offline; real use would.
      code: 'async function run(input) { if (input.percent === -1) await host.fetch("https://api.example.org/"); return { total: input.amount * (1 + input.percent / 100) }; }',
    };
    const { rt } = scripted([networked]);
    await rt.scheduler.run(createPlan('money.add_percent')).done;
    expect(rt.registry.get('money.add_percent')!.manifest.effects).toEqual(['network:api.example.org']);

    const run = rt.scheduler.run({
      intent: 'use',
      nodes: [{ id: 'calc', cap: 'money.add_percent', in: { amount: 1, percent: 0 } }],
    });
    await sleep(20);
    expect(rt.scheduler.pendingApprovals()).toMatchObject([{ cap: 'money.add_percent', effects: ['network:api.example.org'] }]);
    rt.scheduler.resolveApproval(run.id, 'calc', true, { remember: true });
    expect((await run.done).outputs.calc).toEqual({ total: 1 });
    // Remembered for this capability only.
    expect(rt.policy.decide(rt.registry.get('money.add_percent')!.manifest).decision).toBe('allow');
  });

  it('keeps each capability’s storage private and persistent', async () => {
    const counter = {
      ...goodDraft,
      description: 'Counts calls.',
      input: schema({}),
      output: schema({ count: { type: 'number' } }),
      store: true,
      idempotent: false,
      code: 'async function run(i, host) { const c = (host.store.get("c") ?? 0) + 1; host.store.set("c", c); return { count: c }; }',
      tests: [
        { name: 'first', input: {}, expect: { count: 1 } },
        { name: 'again', input: {}, check: 'output.count >= 1' },
      ],
    };
    const { rt } = scripted([counter, counter]);
    const make = (name: string) =>
      rt.scheduler.run({ intent: 'x', nodes: [{ id: 'make', cap: 'capability.create', in: { name, purpose: 'count' } }] }).done;
    const call = async (name: string) =>
      ((await rt.scheduler.run({ intent: 'x', nodes: [{ id: 'c', cap: name }] }).done).outputs.c as any).count;
    await make('tally.one');
    await make('tally.two');
    // Test runs wrote to a scratch store, so real use starts from nothing.
    expect(await call('tally.one')).toBe(1);
    expect(await call('tally.one')).toBe(2);
    expect(await call('tally.two')).toBe(1);
    expect(rt.policy.decide(rt.registry.get('tally.one')!.manifest).decision).toBe('allow');
  });
});

describe('extending itself from a request', () => {
  it('builds what is missing, then goes back and does what was asked', async () => {
    const { rt, session, calls } = scripted(
      [goodDraft],
      [
        {
          reply: 'I cannot do that yet, so I am building it.',
          nodes: [{ id: 'make', cap: 'capability.create', in: { name: 'money.add_percent', purpose: 'Add a percentage.' }, label: 'Building a new capability' }],
        },
        {
          reply: '',
          nodes: [
            { id: 'calc', cap: 'money.add_percent', in: { amount: 80, percent: 25 } },
            { id: 'fmt', cap: 'text.format', in: { template: 'That comes to {t}.', values: { t: { $ref: 'calc.total' } } } },
            { id: 'say', cap: 'speech.say', in: { text: { $ref: 'fmt.text' } } },
          ],
        },
      ],
    );
    await session.utterance('What is 80 plus 25 percent?');
    await sleep(400);

    const planner = calls.filter((c) => c.prompt.includes('The user now says'));
    expect(planner).toHaveLength(2);
    expect(planner[1]!.prompt).toMatch(/capability \\?"money.add_percent\\?" now exists.*What is 80 plus 25 percent\?/s);
    const replies = rt.log.query({ type: 'reply' }).map((e) => e.data.text);
    expect(replies[0]).toBe('I cannot do that yet, so I am building it.');
    expect(replies[1]).toMatch(/^I have added a new capability, money.add_percent/);
    expect(replies.at(-1)).toBe('That comes to 100.');
  });
});
