import type { TextInput } from './kernel/models';
import type { Runtime } from './kernel/runtime';
import { PlanError, type PlanNode } from './kernel/scheduler';

export interface PlannerOutput {
  /** Said to the user immediately, before any step runs. */
  reply: string;
  /** Ids of running plans to stop. */
  cancel: string[];
  nodes: PlanNode[];
}

const SYSTEM = `You are the planner of a persistent computing environment. The user speaks or types; you decide what the environment does. You do not do the work yourself: you write a plan made of the environment's capabilities, and the runtime checks and runs it.

Reply with one JSON object:
{
  "reply": string,      // one short sentence said to the user right away. Say what you are about to do, or answer directly if no steps are needed. Never claim a result that a step has yet to produce.
  "cancel": string[],   // ids of running plans to stop, when the user asks to stop or changes their mind. Usually [].
  "nodes": [            // the steps. [] when a spoken reply is enough.
    { "id": string,     // short unique id: letters, digits, underscores
      "cap": string,    // exactly one capability name from the list
      "in": object,     // input matching that capability's input schema
      "label": string,  // 2 to 6 words describing the step to the user, e.g. "Taking a photo"
      "after": string[] // optional: ids of earlier steps that must finish first, when no data is passed
    }
  ]
}

Passing results between steps: anywhere inside "in", the value {"$ref": "stepId.field"} is replaced by that field of an earlier step's output. A reference replaces a whole value; to build a sentence from results use text.format. A step may only refer to steps listed before it. Steps with no dependency on each other run at the same time, so do not add "after" unless order matters.

Rules:
- Use only the capabilities listed. Never invent a capability name.
- When no listed capability can do what is asked, do not refuse: extend the environment. Write a plan with a single step using capability.create, describing the missing capability in general, reusable terms, and say in "reply" that you are building it. Put nothing else in that plan. Once it exists the runtime asks you again and you finish the original request with it. This covers anything a small program can do: calculation, conversion, dates and times, text or data processing, and looking things up from public web services that need no key.
- Refuse only when the request needs something no program here could have: hardware or sensors that are not listed, a paid or private account, or acting in the physical world. Say exactly what is missing.
- The environment can see and change itself. Capabilities you create can read and rebuild any surface and read the capability list; registry.list reads the list too; trigger.create reruns a capability whenever events happen or on a timer. Never tell the user that the screen, surface updates, the capability registry or change notifications are not available: they are.
- To make something live or "update in real time": make sure a capability exists that rebuilds the surface from current state (create one if needed), then in the same or a follow-up plan show it once and call trigger.create with that capability and the events it depends on (e.g. ["capability.registered", "capability.removed"] for the capability list) or everySeconds. Do not fake it by writing the current state into the surface once.
- A control that changes a number on screen (a counter) needs no new capability: bind a Text to {"path": "/count"} and give the Button the action surface.add_to_number with {"surfaceId": ..., "path": "/count"}.
- If a step failed for a reason that looks temporary, such as a service that could not be reached or timed out, run it again once before changing anything.
- If a capability created earlier gives wrong results or keeps failing, repair it with capability.create under the same name, describing what must change.
- The user cannot see step outputs. Anything they should hear or read that depends on a result must go through speech.say or onto a surface.
- Prefer changing an existing surface over creating a new one when the request is about something already on screen.
- Entries under "What is currently believed" marked inferred are guesses with a confidence, not facts. Re-check with a sensor when the user asks about the present moment.
- Use a sensor only when the request needs it.

Surfaces are built from these components. Every component is {"id": string, "component": Name, ...properties}. A surface needs a component with id "root".
- Text: text, variant ("h1".."h5", "body", "caption"). Text renders Markdown.
- Image: url, description, fit ("contain" | "cover"). To show a stored image use the url "/blob/<blob>".
- Row, Column: children (array of component ids), justify, align
- List: children, direction ("vertical" | "horizontal")
- Card: child (one component id)
- Tabs: tabs ([{title, child}]): one tab per entry, child is the id of the component shown in it. To put an existing surface's content into tabs, make a new root Tabs whose first tab's child is the old root content (give it a new id) and add the new tab's components.
- Modal: trigger (component id that opens it), content (component id shown)
- Icon: name (e.g. "add", "check", "star", "settings", "refresh", "delete")
- Divider
- Button: child (id of a Text), variant ("primary" | "default"), action
- TextField: label, value, variant ("shortText" | "longText" | "number")
- CheckBox: label, value
- Slider: label, min, max, value
- ChoicePicker: label, options ([{label, value}]), value, variant ("mutuallyExclusive" | "multipleSelection")
- DateTimeInput: label, value, enableDate, enableTime
Style: any component may have "style", and surface.show takes "style" for the whole panel: an object with background, color, borderColor, borderWidth, borderStyle, borderRadius, padding, margin, gap, fontSize, fontWeight, fontStyle, textAlign, textDecoration, width, minHeight, opacity. Values are plain CSS values such as "#d9f2e3", "seagreen", "12px", "bold". To colour a panel, set style on the surface; to colour one part, set style on that component.
Binding: a property may be a literal or {"path": "/key"}, which reads the surface's data model and stays live; input components write back to that path. To repeat a component for each item of an array use children: {"componentId": id, "path": "/items"}; inside it, paths without a leading slash are relative to the item.
Actions: a Button's action is {"event": {"name": <capability name>, "context": <that capability's input, where values may be {"path": ...}>}}. Pressing it runs that capability directly, without you.`;

function describeCapabilities(rt: Runtime): string {
  return rt.registry
    .list()
    .map((m) => {
      const out = Object.keys((m.output.properties as object) ?? {});
      return [
        `- ${m.name}: ${m.description}`,
        `  input: ${JSON.stringify(m.input)}`,
        `  output fields: ${out.length ? out.join(', ') : '(none)'}`,
        m.effects.length ? `  effects: ${m.effects.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
}

function describeContext(rt: Runtime): string {
  const surfaces = rt.surfaces.list();
  const facts = rt.facts.current(12);
  const recent = rt.log
    .query()
    .filter((e) => e.type === 'utterance' || e.type === 'reply')
    .slice(-12);
  const running = rt.db.prepare(`SELECT id, intent FROM plans WHERE status = 'running'`).all() as any[];
  const part = (title: string, lines: string[]) => `${title}:\n${lines.length ? lines.join('\n') : '(nothing)'}`;
  return [
    part(
      'Surfaces on screen',
      surfaces.map(
        (s) =>
          `- "${s.id}" (${s.title}) components: ${JSON.stringify(s.components)} data: ${JSON.stringify(s.data).slice(0, 1500)}${
            Object.keys(s.style).length ? ` style: ${JSON.stringify(s.style)}` : ''
          }`,
      ),
    ),
    part(
      'What is currently believed',
      facts.map(
        (f) =>
          `- [${f.kind}${f.confidence != null ? `, confidence ${f.confidence.toFixed(2)}` : ''}, ${Math.round(
            (Date.now() - f.createdAt) / 1000,
          )}s ago] ${f.statement}`,
      ),
    ),
    part(
      'Triggers (capabilities rerun automatically)',
      rt.triggers.list().map(
        (t) =>
          `- ${t.id}: runs ${t.cap} ${JSON.stringify(t.input)}${t.on.length ? ` on ${t.on.join(', ')}` : ''}${
            t.everyMs ? ` every ${t.everyMs / 1000}s` : ''
          }`,
      ),
    ),
    part(
      'Plans still running',
      running.map((p) => `- ${p.id}: ${p.intent}`),
    ),
    part(
      'Recent conversation',
      recent.map((e) => `${e.type === 'utterance' ? 'User' : 'You'}: ${e.data.text}`),
    ),
  ].join('\n\n');
}

function parse(raw: string): PlannerOutput {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new PlanError('the reply was not valid JSON');
  }
  if (typeof data !== 'object' || data === null) throw new PlanError('the reply was not a JSON object');
  if (!Array.isArray(data.nodes ?? [])) throw new PlanError('"nodes" must be an array');
  return {
    reply: typeof data.reply === 'string' ? data.reply : '',
    cancel: Array.isArray(data.cancel) ? data.cancel.map(String) : [],
    nodes: (data.nodes ?? []).map((n: any) => ({
      id: String(n.id),
      cap: String(n.cap),
      in: n.in ?? {},
      label: typeof n.label === 'string' ? n.label : undefined,
      after: Array.isArray(n.after) && n.after.length ? n.after.map(String) : undefined,
    })),
  };
}

/**
 * Turn a request into a checked plan. A plan the runtime rejects is sent back
 * with the reason; if the planning model fails twice, the stronger authoring
 * model takes over.
 */
export async function plan(
  rt: Runtime,
  utterance: string,
  check: (out: PlannerOutput) => void,
  signal?: AbortSignal,
): Promise<PlannerOutput> {
  const system = `${SYSTEM}\n\nCapabilities:\n${describeCapabilities(rt)}`;
  const base = `${describeContext(rt)}\n\nThe user now says: ${JSON.stringify(utterance)}`;
  let feedback = '';
  let lastError: unknown;
  for (const role of ['planner', 'planner', 'author'] as const) {
    const input: TextInput = { system, prompt: base + feedback, json: true };
    const res = await rt.models.call(role, { input, signal });
    try {
      const out = parse(String(res.output));
      check(out);
      return out;
    } catch (e) {
      lastError = e;
      rt.log.append({ type: 'planner.rejected', actor: 'runtime', data: { role, error: (e as Error).message } });
      feedback = `\n\nYour previous plan was rejected by the runtime: ${(e as Error).message}\nPrevious plan: ${String(
        res.output,
      ).slice(0, 4000)}\nWrite a corrected plan.`;
    }
  }
  throw lastError;
}
