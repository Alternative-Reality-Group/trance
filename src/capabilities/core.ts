import type { TextInput } from '../kernel/models';
import type { CapImpl, Manifest } from '../kernel/registry';
import type { Runtime, Services } from '../kernel/runtime';
import { STYLE_KEYS } from '../kernel/surfaces';
import { BLOB_REF_SCHEMA, type BlobRef } from '../kernel/world';

type Def = [Omit<Manifest, 'version' | 'tier'>, CapImpl<Services>];

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const STYLE_SCHEMA = {
  type: 'object',
  description: `CSS-like look of the panel or component: ${STYLE_KEYS.join(', ')}. Values are colours (e.g. "#1f8a4c", "seagreen"), lengths ("12px") or keywords.`,
  propertyNames: { enum: [...STYLE_KEYS] },
  additionalProperties: { type: 'string' },
};

const defs: Def[] = [
  // ---- interface ------------------------------------------------------------
  [
    {
      name: 'surface.show',
      description:
        'Create a persistent on-screen surface, or patch an existing one. Components are merged by id: to change a surface send only the components that change. `data` is merged into the surface’s data model at the top level. `style` sets the look of the whole panel (e.g. its background colour); any component may also carry its own `style`.',
      input: obj(
        {
          surfaceId: { type: 'string', description: 'lowercase id, e.g. "notes"' },
          title: { type: 'string' },
          components: { type: 'array', items: { type: 'object' } },
          remove: { type: 'array', items: { type: 'string' }, description: 'component ids to delete' },
          data: { type: 'object' },
          style: STYLE_SCHEMA,
        },
        ['surfaceId'],
      ),
      output: obj({ surfaceId: { type: 'string' } }, ['surfaceId']),
      effects: ['ui.write'],
      idempotent: true,
    },
    (input, ctx) => ({ surfaceId: ctx.services.surfaces.show(input).id }),
  ],
  [
    {
      name: 'surface.set_data',
      description:
        'Set one value in a surface’s data model, at a path such as "/caption". Everything bound to that path updates.',
      input: obj({ surfaceId: { type: 'string' }, path: { type: 'string' }, value: {} }, ['surfaceId', 'path', 'value']),
      output: obj({}),
      effects: ['ui.write'],
      idempotent: true,
    },
    (input, ctx) => (ctx.services.surfaces.setData(input.surfaceId, input.path, input.value), {}),
  ],
  [
    {
      name: 'surface.add_to_number',
      description:
        'Add `by` (default 1, may be negative) to the number at `path` in a surface’s data model, treating a missing value as 0. Returns the new `value`. Ideal as a Button action for counters.',
      input: obj({ surfaceId: { type: 'string' }, path: { type: 'string' }, by: { type: 'number' } }, ['surfaceId', 'path']),
      output: obj({ value: { type: 'number' } }, ['value']),
      effects: ['ui.write'],
      idempotent: false,
    },
    (input, ctx) => {
      const surface = ctx.services.surfaces.get(input.surfaceId);
      if (!surface) throw new Error(`there is no surface "${input.surfaceId}"`);
      let cur: any = surface.data;
      for (const key of String(input.path).split('/').filter(Boolean)) cur = cur == null ? undefined : cur[key];
      const value = (typeof cur === 'number' ? cur : Number(cur) || 0) + (input.by ?? 1);
      ctx.services.surfaces.setData(input.surfaceId, input.path, value);
      return { value };
    },
  ],
  [
    {
      name: 'surface.remove',
      description: 'Remove a surface from the screen and from storage.',
      input: obj({ surfaceId: { type: 'string' } }, ['surfaceId']),
      output: obj({}),
      effects: ['ui.write'],
      idempotent: true,
    },
    (input, ctx) => (ctx.services.surfaces.remove(input.surfaceId), {}),
  ],

  // ---- perception -----------------------------------------------------------
  [
    {
      name: 'camera.capture',
      description: 'Take a single still photo with the user’s camera. Captures one frame only.',
      input: obj({}),
      output: obj({ image: BLOB_REF_SCHEMA }, ['image']),
      effects: ['sensor.camera'],
      idempotent: true,
      timeoutMs: 20_000,
    },
    async (_input, ctx) => {
      ctx.progress('Waiting for the camera');
      const frame = await ctx.services.sensors.capture('camera', ctx.signal);
      const image = ctx.services.blobs.put(frame.data, frame.mime);
      ctx.services.facts.add('observed', `A camera photo was taken (blob ${image.blob.slice(0, 8)})`, {
        ttlMs: 10 * 60_000,
      });
      return { image };
    },
  ],
  [
    {
      name: 'vision.ask',
      description:
        'Answer a question about an image. `answer` is a short direct answer (a bare number for a counting question); `confidence` is 0 to 1. The answer is an inference, not a fact.',
      input: obj({ image: BLOB_REF_SCHEMA, question: { type: 'string' } }, ['image', 'question']),
      output: obj({ answer: { type: 'string' }, confidence: { type: 'number' } }, ['answer', 'confidence']),
      effects: ['model:vision'],
      idempotent: true,
    },
    async (input, ctx) => {
      const stored = ctx.services.blobs.get((input.image as BlobRef).blob);
      if (!stored) throw new Error('that image is no longer available');
      ctx.progress('Looking at the image');
      const req: TextInput = {
        system:
          'Answer the question about the image. Reply with a JSON object {"answer": string, "confidence": number}. ' +
          'Keep "answer" as short as possible: for a counting question give only the number. ' +
          '"confidence" is your honest probability from 0 to 1 that the answer is correct. ' +
          'If the image does not show what is asked, say so in "answer" and give low confidence.',
        prompt: input.question,
        images: [stored],
        json: true,
      };
      const res = await ctx.services.models.call(
        'vision',
        { input: req, signal: ctx.signal },
        { planId: ctx.planId, nodeId: ctx.nodeId },
      );
      const parsed = JSON.parse(String(res.output));
      const answer = String(parsed.answer ?? '');
      const confidence = Math.min(1, Math.max(0, Number(parsed.confidence) || 0));
      ctx.services.facts.add('inferred', `Asked of a photo: "${input.question}" Answer: ${answer}`, {
        confidence,
        ttlMs: 2 * 60_000,
      });
      return { answer, confidence };
    },
  ],

  // ---- output ---------------------------------------------------------------
  [
    {
      name: 'speech.say',
      description:
        'Say something to the user, aloud when voice is on and always as text. Use it for results that only exist after other steps have run.',
      input: obj({ text: { type: 'string' } }, ['text']),
      output: obj({}),
      effects: ['ui.speak'],
      idempotent: false,
    },
    (input, ctx) => {
      ctx.services.log.append({
        type: 'reply',
        actor: 'model',
        planId: ctx.planId,
        nodeId: ctx.nodeId,
        data: { text: String(input.text) },
      });
      return {};
    },
  ],
  [
    {
      name: 'text.format',
      description:
        'Build a string from a template. Each {name} in `template` is replaced by `values.name`. Use it to combine results of earlier steps into a sentence or a prompt.',
      input: obj({ template: { type: 'string' }, values: { type: 'object' } }, ['template']),
      output: obj({ text: { type: 'string' } }, ['text']),
      effects: [],
      idempotent: true,
    },
    (input) => ({
      text: String(input.template).replace(/\{(\w+)\}/g, (whole, key) =>
        input.values && key in input.values ? String(input.values[key]) : whole,
      ),
    }),
  ],
];

/** Capabilities that act on the runtime itself, so they are built with it in hand. */
function runtimeDefs(rt: Runtime): Def[] {
  return [
    [
      {
        name: 'registry.list',
        description:
          'List every capability the environment has right now: `capabilities` is an array of {name, description, tier, version}, where tier is "builtin" or "generated".',
        input: obj({}),
        output: obj(
          {
            capabilities: {
              type: 'array',
              items: obj(
                { name: { type: 'string' }, description: { type: 'string' }, tier: { type: 'string' }, version: { type: 'number' } },
                ['name', 'description', 'tier', 'version'],
              ),
            },
          },
          ['capabilities'],
        ),
        effects: ['registry.read'],
        idempotent: true,
      },
      () => ({
        capabilities: rt.registry
          .list()
          .map(({ name, description, tier, version }) => ({ name, description, tier, version })),
      }),
    ],
    [
      {
        name: 'trigger.create',
        description:
          'Make the environment run a capability by itself from now on: whenever one of the events in `on` happens, every `everySeconds`, or both. It also runs once immediately. Use it to keep a surface live: give it the capability that redraws the surface. Useful events: "capability.registered" and "capability.removed" (the capability list changed), "fact.added", "utterance", "reply", "policy.granted". A trailing * matches a prefix, e.g. "capability.*". Giving an existing `triggerId` replaces that trigger.',
        input: obj(
          {
            cap: { type: 'string', description: 'capability to run' },
            input: { type: 'object', description: 'its input' },
            on: { type: 'array', items: { type: 'string' } },
            everySeconds: { type: 'number', minimum: 1 },
            label: { type: 'string', description: '2 to 6 words shown while it runs' },
            triggerId: { type: 'string' },
          },
          ['cap'],
        ),
        output: obj({ triggerId: { type: 'string' } }, ['triggerId']),
        effects: ['store.write'],
        idempotent: true,
      },
      (input) => {
        const cap = rt.registry.get(String(input.cap));
        if (!cap) throw new Error(`there is no capability named "${input.cap}"`);
        const problem = rt.registry.checkInput(cap.manifest.name, input.input ?? {});
        if (problem) throw new Error(`invalid input for "${cap.manifest.name}": ${problem}`);
        const spec = rt.triggers.create({
          id: input.triggerId,
          cap: cap.manifest.name,
          input: input.input ?? {},
          on: input.on ?? [],
          everyMs: input.everySeconds ? Math.round(input.everySeconds * 1000) : undefined,
          label: input.label,
        });
        return { triggerId: spec.id };
      },
    ],
    [
      {
        name: 'trigger.remove',
        description: 'Stop a trigger made with trigger.create.',
        input: obj({ triggerId: { type: 'string' } }, ['triggerId']),
        output: obj({}),
        effects: ['store.write'],
        idempotent: true,
      },
      (input) => (rt.triggers.remove(String(input.triggerId)), {}),
    ],
  ];
}

/** Register the capabilities that ship with the runtime. */
export function registerCore(rt: Runtime): void {
  for (const [manifest, impl] of [...defs, ...runtimeDefs(rt)]) {
    rt.registry.register({ ...manifest, version: 1, tier: 'builtin' }, impl);
  }
}
