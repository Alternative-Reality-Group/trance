import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Manifest } from '../src/core/kernel/registry';
import { type Runtime, type RuntimeOptions, createRuntime } from '../src/core/kernel/runtime';
import { nodePlatform } from '../src/platforms/node';
import { sleep } from '../src/core/kernel/util';

export function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'trance-')), 'env.db');
}

export function boot(dbPath = tempDb(), opts: Partial<RuntimeOptions> = {}): Runtime & { dbPath: string } {
  return { ...createRuntime({ platform: nodePlatform({ dbPath }), ...opts }), dbPath };
}

export function manifest(name: string, over: Partial<Manifest> = {}): Manifest {
  return {
    name,
    version: 1,
    description: name,
    tier: 'builtin',
    input: { type: 'object' },
    output: { type: 'object' },
    effects: [],
    idempotent: true,
    ...over,
  };
}

/** Generic test vocabulary: nothing here knows about any demo. */
export function registerBasics(rt: Runtime, trace: string[] = []) {
  rt.registry.register(
    manifest('test.value', {
      input: { type: 'object', properties: { value: {} }, required: ['value'] },
      output: { type: 'object', properties: { value: {} }, required: ['value'] },
    }),
    (input) => (trace.push(`value:${JSON.stringify(input.value)}`), { value: input.value }),
  );
  rt.registry.register(
    manifest('test.add', {
      input: {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b'],
        additionalProperties: false,
      },
      output: { type: 'object', properties: { sum: { type: 'number' } }, required: ['sum'] },
    }),
    (input) => (trace.push('add'), { sum: input.a + input.b }),
  );
  rt.registry.register(
    manifest('test.wait', {
      input: { type: 'object', properties: { ms: { type: 'number' }, tag: { type: 'string' } }, required: ['ms'] },
      output: { type: 'object', properties: { tag: { type: 'string' } } },
    }),
    async (input, ctx) => {
      trace.push(`start:${input.tag}`);
      ctx.progress(`waiting ${input.ms} ms`);
      await sleep(input.ms, ctx.signal);
      trace.push(`end:${input.tag}`);
      return { tag: input.tag ?? '' };
    },
  );
  rt.registry.register(manifest('test.fail'), () => {
    throw new Error('boom');
  });
  return trace;
}
