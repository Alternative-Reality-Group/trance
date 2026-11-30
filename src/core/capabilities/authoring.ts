import type { TextInput } from '../kernel/models';
import type { CapImpl, Manifest } from '../kernel/registry';
import type { Runtime, Services } from '../kernel/runtime';
import { type Grants, runSandboxed } from '../kernel/sandbox';
import type { SurfaceAccess } from '../kernel/surfaces';

/** Everything needed to run a generated capability again in a later session. */
export interface Bundle {
  code: string;
  hosts: string[];
  store: boolean;
  /** May read and change surfaces through host.ui. */
  ui?: boolean;
  /** May read the list of capabilities through host.capabilities. */
  registry?: boolean;
  tests: Test[];
}

interface Test {
  name: string;
  input: unknown;
  /** Fields the output must contain with exactly these values. */
  expect?: Record<string, unknown>;
  /** A JavaScript expression over `input` and `output` that must be true. */
  check?: string;
}

interface Draft extends Bundle {
  description: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  idempotent: boolean;
}

/** Equality for test expectations: exact, except that numbers may differ by floating-point rounding. */
function matches(got: unknown, want: unknown): boolean {
  if (typeof got === 'number' && typeof want === 'number') {
    return got === want || Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(got), Math.abs(want));
  }
  if (Array.isArray(got) && Array.isArray(want)) {
    return got.length === want.length && got.every((g, i) => matches(g, want[i]));
  }
  if (got && want && typeof got === 'object' && typeof want === 'object' && !Array.isArray(got) && !Array.isArray(want)) {
    const a = got as Record<string, unknown>;
    const b = want as Record<string, unknown>;
    const keys = Object.keys(b);
    return keys.length === Object.keys(a).length && keys.every((k) => k in a && matches(a[k], b[k]));
  }
  return got === want;
}

const MAX_ATTEMPTS = 3;
const NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

const AUTHOR_SYSTEM = `You write a new capability for a computing environment that extends itself. A capability is one small JavaScript function with a typed interface. It will be tested, then run many times, in a locked-down sandbox.

Reply with one JSON object:
{
  "description": string,   // one or two sentences for the planner: what it does, what each output field means, units
  "input": object,         // JSON Schema for the input object: type "object", "properties", "required", "additionalProperties": false
  "output": object,        // JSON Schema for the returned object, same form. Every field you return must be declared.
  "hosts": string[],       // exact host names the code calls over HTTPS, e.g. ["api.example.org"]. [] if none.
  "store": boolean,        // true only if it must remember values between calls
  "ui": boolean,           // true if it reads or changes what is on screen (host.ui)
  "registry": boolean,     // true if it reads the list of capabilities (host.capabilities)
  "idempotent": boolean,   // true if running it twice with the same input is harmless
  "code": string,          // the source: must define  async function run(input, host) { ... }  returning the output object
  "tests": [               // 2 to 4 tests that prove it works
    { "name": string, "input": object,
      "expect": object,    // optional: output fields that must equal these values exactly
      "check": string }    // optional: a JavaScript expression over  input  and  output  that must be true
  ]
}

The sandbox:
- Plain JavaScript (ES2020). No import, no require, no modules, no Node or browser APIs.
- Available: the standard built-ins (Math, JSON, Date, RegExp, Map, Set, typed arrays and so on) and console.log.
- NOT available: Intl, setTimeout, fetch, process, files, environment variables, other capabilities.
- host.fetch(url, { method, headers, body }) exists only if "hosts" is non-empty. It returns { status, ok, text, json } where json is the parsed body or null. HTTPS only, GET or POST only, only the declared hosts, redirects are not followed (a redirect returns its status and "location"), 1 MB and 10 seconds per request, at most 8 requests per call. No cookies or authorization headers are sent.
- host.store.get(key) and host.store.set(key, value) exist only if "store" is true. Values are JSON.
- host.ui exists only if "ui" is true. It works on surfaces, the persistent panels on screen; each is {id, title, components, data, style}:
    host.ui.list()                         every surface
    host.ui.get(surfaceId)                 one surface, or null
    host.ui.show({surfaceId, title?, components?, remove?, data?, style?})   create a surface or patch one; components merge by id
    host.ui.setData(surfaceId, path, value)   set one value in a surface's data model, e.g. path "/count"
    host.ui.remove(surfaceId)
  Components are A2UI components exactly as the planner uses them: {"id", "component", ...properties}, with one "root". "style" (on the surface or on a component) takes background, color, borderColor, borderRadius, padding, fontSize, fontWeight, textAlign and similar CSS properties with plain values.
- host.capabilities.list() exists only if "registry" is true: an array of {name, description, tier, version, input, output}.
- All host.* calls except fetch are synchronous.
- One call has 20 seconds and 64 MB.
- A capability runs when it is called. Do not try to poll, wait or subscribe: write it to do the job once. The environment can run it again automatically whenever something changes (triggers), so a capability that redraws a surface from current state is all that "live" or "real time" needs.
- Tests run against a private copy of the screen, so they may create and change surfaces freely.

Rules:
- Use only web services that are public and need no API key or account. If the job cannot be done without a key, an account, hardware, or anything the sandbox lacks, reply instead with {"impossible": "<one sentence saying what is missing>"}. Reading or changing surfaces, reading the capability list and being rerun on changes are NOT missing: they are listed above.
- Make it general: take the varying parts as input instead of fixing them in the code.
- Validate input and throw new Error("clear message") when something is wrong or a service fails. Never return made-up data.
- Keep outputs small and structured: numbers as numbers, with units stated in the description.
- Every test must have "expect" or "check". Use "expect" for exact, deterministic results. For results that depend on the network or the time, use "check" to assert type and plausibility (for example "typeof output.celsius === 'number' && output.celsius > -90 && output.celsius < 60").`;

/** The host.ui and host.capabilities operations, over the given surfaces. */
function callsFor(rt: Runtime, bundle: Bundle, surfaces: SurfaceAccess): Grants['calls'] {
  const calls: NonNullable<Grants['calls']> = {};
  if (bundle.ui) {
    calls['ui.list'] = () => surfaces.list();
    calls['ui.get'] = (id) => surfaces.get(String(id)) ?? null;
    calls['ui.show'] = (patch) => surfaces.show(patch);
    calls['ui.setData'] = (id, path, value) => (surfaces.setData(String(id), path, value), null);
    calls['ui.remove'] = (id) => (surfaces.remove(String(id)), null);
  }
  if (bundle.registry) {
    calls['capabilities.list'] = () =>
      rt.registry.list().map(({ name, description, tier, version, input, output }) => ({ name, description, tier, version, input, output }));
  }
  return calls;
}

function grantsFor(rt: Runtime, name: string, bundle: Bundle): Grants {
  const grants: Grants = { hosts: bundle.hosts, calls: callsFor(rt, bundle, rt.surfaces) };
  if (bundle.store) {
    grants.store = {
      get: (key) => {
        const row = rt.db.prepare(`SELECT value FROM capability_store WHERE cap = ? AND key = ?`).get(name, key) as
          | { value: string }
          | undefined;
        return row ? JSON.parse(row.value) : null;
      },
      set: (key, value) => {
        rt.db
          .prepare(
            `INSERT INTO capability_store (cap, key, value) VALUES (?, ?, ?)
             ON CONFLICT(cap, key) DO UPDATE SET value = excluded.value`,
          )
          .run(name, key, JSON.stringify(value ?? null));
      },
    };
  }
  return grants;
}

/** The implementation of a generated capability: its code, run in the sandbox with its declared grants only. */
function sandboxed(rt: Runtime, name: string, bundle: Bundle): CapImpl<Services> {
  return async (input, ctx) => {
    const { output, logs } = await runSandboxed(bundle.code, input, {
      grants: grantsFor(rt, name, bundle),
      egress: rt.egress,
      runner: rt.sandbox,
      timeoutMs: 20_000,
      signal: ctx.signal,
    });
    for (const line of logs.slice(0, 3)) ctx.progress(line);
    return output;
  };
}

function effectsOf(bundle: Bundle): string[] {
  return [
    ...bundle.hosts.map((h) => `network:${h}`),
    ...(bundle.store ? ['store.own'] : []),
    ...(bundle.ui ? ['ui.write'] : []),
    ...(bundle.registry ? ['registry.read'] : []),
  ];
}

/** Bring back the capabilities created in earlier sessions. Returns how many were loaded. */
export function loadGenerated(rt: Runtime): number {
  let loaded = 0;
  for (const { manifest, source } of rt.registry.stored('generated')) {
    if (!source) continue;
    try {
      const bundle = JSON.parse(source) as Bundle;
      rt.registry.register(manifest, sandboxed(rt, manifest.name, bundle), source);
      loaded++;
    } catch (e) {
      rt.log.append({ type: 'error', data: { message: `could not load ${manifest.name}: ${(e as Error).message}` } });
    }
  }
  return loaded;
}

function parseDraft(raw: string): Draft | { impossible: string } {
  let d: any;
  try {
    d = JSON.parse(raw);
  } catch {
    throw new Error('the reply was not valid JSON');
  }
  if (typeof d?.impossible === 'string') return { impossible: d.impossible };
  const problems: string[] = [];
  if (typeof d?.description !== 'string' || !d.description.trim()) problems.push('"description" is missing');
  if (typeof d?.code !== 'string' || !/\bfunction\s+run\s*\(/.test(d.code)) problems.push('"code" must define function run(input, host)');
  for (const key of ['input', 'output'] as const) {
    if (d?.[key]?.type !== 'object' || typeof d[key].properties !== 'object') {
      problems.push(`"${key}" must be a JSON Schema of type "object" with "properties"`);
    }
  }
  const hosts: string[] = Array.isArray(d?.hosts) ? d.hosts.map((h: unknown) => String(h).toLowerCase()) : [];
  for (const h of hosts) if (!HOST.test(h)) problems.push(`"${h}" is not a plain host name`);
  if (hosts.length > 4) problems.push('at most 4 hosts');
  const tests: Test[] = Array.isArray(d?.tests) ? d.tests : [];
  if (tests.length < 2 || tests.length > 4) problems.push('give 2 to 4 tests');
  tests.forEach((t, i) => {
    if (t?.expect === undefined && typeof t?.check !== 'string') problems.push(`test ${i + 1} has neither "expect" nor "check"`);
  });
  if (problems.length) throw new Error(problems.join('; '));
  return {
    description: d.description.trim(),
    input: d.input,
    output: d.output,
    hosts,
    store: d.store === true,
    ui: d.ui === true,
    registry: d.registry === true,
    idempotent: d.idempotent !== false,
    code: d.code,
    tests: tests.map((t, i) => ({ name: String(t.name ?? `test ${i + 1}`), input: t.input ?? {}, expect: t.expect, check: t.check })),
  };
}

const create: CapImpl<Services> = async (input, ctx) => {
  const rt = ctx.services as unknown as Runtime & { registry: Runtime['registry'] };
  const name = String(input.name);
  const existing = rt.registry.get(name);
  if (existing && existing.manifest.tier !== 'generated') {
    throw new Error(`"${name}" is built in and cannot be replaced; choose another name`);
  }
  const previous = rt.registry.stored('generated').find((s) => s.manifest.name === name);
  const cause = { planId: ctx.planId, nodeId: ctx.nodeId };

  const brief = [
    `Name: ${name}`,
    `What it must do: ${input.purpose}`,
    previous?.source
      ? `This replaces an existing version. Its current code:\n${(JSON.parse(previous.source) as Bundle).code}`
      : '',
    `Capabilities that already exist (do not duplicate them): ${rt.registry.list().map((m) => m.name).join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  let feedback = '';
  let lastProblem = 'no attempt was made';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    ctx.progress(attempt === 1 ? 'Designing and writing the code' : `Rewriting after a failed check (attempt ${attempt} of ${MAX_ATTEMPTS})`);
    const req: TextInput = { system: AUTHOR_SYSTEM, prompt: brief + feedback, json: true };
    const res = await rt.models.call('author', { input: req, signal: ctx.signal }, cause);
    const raw = String(res.output);

    try {
      const draft = parseDraft(raw);
      if ('impossible' in draft) {
        rt.log.append({ type: 'capability.impossible', actor: 'model', ...cause, data: { name, reason: draft.impossible } });
        throw Object.assign(new Error(`this cannot be built here: ${draft.impossible}`), { final: true });
      }
      const manifest: Manifest = {
        name,
        version: (previous?.manifest.version ?? 0) + 1,
        description: draft.description,
        tier: 'generated',
        input: draft.input,
        output: draft.output,
        effects: effectsOf(draft),
        idempotent: draft.idempotent,
        timeoutMs: 25_000,
      };
      const bundle: Bundle = {
        code: draft.code,
        hosts: draft.hosts,
        store: draft.store,
        ui: draft.ui,
        registry: draft.registry,
        tests: draft.tests,
      };
      rt.log.append({
        type: 'capability.drafted',
        actor: 'model',
        ...cause,
        data: {
          name,
          attempt,
          description: draft.description,
          hosts: draft.hosts,
          store: draft.store,
          ui: draft.ui,
          registry: draft.registry,
          code: draft.code,
          tests: draft.tests,
        },
      });

      // Tests run against a scratch store and a scratch screen so that nothing they write is kept or shown.
      const scratch = new Map<string, unknown>();
      const grants: Grants = {
        hosts: bundle.hosts,
        store: bundle.store ? { get: (k) => scratch.get(k) ?? null, set: (k, v) => void scratch.set(k, v) } : undefined,
        calls: callsFor(rt, bundle, rt.surfaces.scratch()),
      };
      // Register the candidate's schemas under a throwaway name to check them and to validate test data.
      const probe = `draft.${name.replace(/\./g, '_')}`;
      rt.registry.register({ ...manifest, name: probe }, () => ({}), undefined, { transient: true });
      try {
        for (const [i, test] of bundle.tests.entries()) {
          const label = `Test ${i + 1} of ${bundle.tests.length} (${test.name})`;
          ctx.progress(`${label}: running`);
          const badInput = rt.registry.checkInput(probe, test.input);
          if (badInput) throw new Error(`${label}: its input does not match the input schema: ${badInput}`);
          let output: unknown;
          try {
            output = (
              await runSandboxed(bundle.code, test.input, {
                grants,
                egress: rt.egress,
                runner: rt.sandbox,
                timeoutMs: 20_000,
                signal: ctx.signal,
              })
            ).output;
          } catch (e) {
            throw new Error(`${label}: the code failed: ${(e as Error).message}`);
          }
          const badOutput = rt.registry.checkOutput(probe, output);
          if (badOutput) throw new Error(`${label}: the result does not match the output schema: ${badOutput}. Result: ${JSON.stringify(output).slice(0, 400)}`);
          if (test.expect) {
            for (const [key, want] of Object.entries(test.expect)) {
              const got = (output as Record<string, unknown>)?.[key];
              if (!matches(got, want)) {
                throw new Error(`${label}: expected ${key} = ${JSON.stringify(want)} but got ${JSON.stringify(got)}`);
              }
            }
          }
          if (test.check) {
            let ok: unknown;
            try {
              ok = (
                await runSandboxed('', test.input, { runner: rt.sandbox, timeoutMs: 2000, expression: { source: test.check, output } })
              ).output;
            } catch (e) {
              throw new Error(`${label}: the check itself failed to run: ${(e as Error).message}`);
            }
            if (ok !== true) throw new Error(`${label}: check "${test.check}" was false for result ${JSON.stringify(output).slice(0, 400)}`);
          }
          ctx.progress(`${label}: passed`);
        }
      } finally {
        rt.registry.unregister(probe);
      }

      const source = JSON.stringify(bundle);
      rt.registry.register(manifest, sandboxed(rt, name, bundle), source);
      ctx.progress('Registered and ready to use');
      rt.log.append({
        type: 'reply',
        actor: 'runtime',
        ...cause,
        data: { text: `I have added a new capability, ${name}: ${draft.description}` },
      });
      return { name, description: draft.description, created: true, tests: bundle.tests.length, attempts: attempt };
    } catch (e) {
      if ((e as any).final || ctx.signal.aborted) throw e;
      lastProblem = (e as Error).message;
      ctx.progress(`Check failed: ${lastProblem.slice(0, 160)}`);
      rt.log.append({ type: 'capability.rejected', ...cause, data: { name, attempt, problem: lastProblem } });
      feedback = `\n\nYour previous attempt was rejected by the runtime.\nProblem: ${lastProblem}\nPrevious attempt:\n${raw.slice(0, 6000)}\nFix the problem and reply with the complete corrected JSON object. If the test was wrong and the code right, fix the test.`;
    }
  }
  throw new Error(`could not produce a working version in ${MAX_ATTEMPTS} attempts. Last problem: ${lastProblem}`);
};

/** Register the capabilities through which the environment extends itself. */
export function registerAuthoring(rt: Runtime): void {
  const obj = (properties: Record<string, unknown>, required: string[]) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });
  rt.registry.register(
    {
      name: 'capability.create',
      version: 1,
      tier: 'builtin',
      description:
        'Write, test and register a new capability when no existing one can do what is needed. It can be any small program: calculation, conversion, text or data processing, a call to a public web service that needs no key or account, or code that reads and rebuilds surfaces on screen and reads the list of capabilities. Also use it to fix or improve a capability created earlier, by giving the same name. Afterwards the new capability is available like any other.',
      input: obj(
        {
          name: { type: 'string', pattern: NAME.source, description: 'new dotted lowercase name, e.g. "units.convert"' },
          purpose: {
            type: 'string',
            description:
              'Precisely what it must do, what goes in and what comes out, written generally so it is reusable beyond this one request',
          },
        },
        ['name', 'purpose'],
      ),
      output: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          created: { type: 'boolean' },
          tests: { type: 'number' },
          attempts: { type: 'number' },
        },
        required: ['name', 'description', 'created'],
      },
      effects: ['model:author', 'store.write'],
      idempotent: true,
      timeoutMs: 240_000,
    },
    // Authoring needs the registry itself, which ordinary capabilities never see.
    (input, ctx) => create(input, { ...ctx, services: rt as unknown as Services }),
  );
  rt.registry.register(
    {
      name: 'capability.remove',
      version: 1,
      tier: 'builtin',
      description: 'Delete a capability that was created at run time, together with anything it stored.',
      input: obj({ name: { type: 'string' } }, ['name']),
      output: obj({}, []),
      effects: ['store.write'],
      idempotent: true,
    },
    (input) => {
      const cap = rt.registry.get(String(input.name));
      if (!cap) throw new Error(`there is no capability named "${input.name}"`);
      if (cap.manifest.tier !== 'generated') throw new Error(`"${input.name}" is built in and cannot be removed`);
      rt.registry.unregister(cap.manifest.name);
      rt.db.prepare(`DELETE FROM capability_store WHERE cap = ?`).run(cap.manifest.name);
      return {};
    },
  );
}
