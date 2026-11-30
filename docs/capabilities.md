# Capabilities

A capability is one typed operation the runtime can run: in a plan the planner wrote, from a button on a
surface, or from a trigger. Every capability has a **manifest** and an **implementation**.

```ts
interface Manifest {
  name: string;          // dotted lowercase, e.g. "notes.append"
  version: number;
  description: string;   // what the planner reads: say what it does and what each output field means
  tier: 'builtin' | 'composite' | 'generated';
  input: JsonSchema;     // checked before every run
  output: JsonSchema;    // checked after every run
  effects: string[];     // everything it can touch beyond its own input: enforced by the policy gate
  idempotent: boolean;   // safe to run again after a crash
  irreversible?: boolean; // always asks the user first
  resources?: string[];  // named pools the scheduler limits, e.g. ["gpu"]
  timeoutMs?: number;
}
```

## Tiers

| Tier | Written by | Runs | Trusted |
|---|---|---|---|
| `builtin` | People, in this repository | In-process, with access to runtime services | Yes |
| `composite` | Reserved for saved plans | Each inner step is policed on its own | Per step |
| `generated` | The `capability.create` agent, at run time | Only inside the QuickJS sandbox | No |

A generated capability can never replace a built-in one with the same name.

## Effects and the policy gate

Effects are strings. The gate decides `allow`, `ask` or `deny` for each one, and the strictest answer
wins.

| Effect | Meaning | Default for built-ins | Default for generated |
|---|---|---|---|
| `ui.write` | Create or change surfaces | allow | allow |
| `ui.speak` | Say something to the user | allow | ask |
| `store.write` | Change the runtime's own records | allow | ask |
| `store.own` | Private key-value storage for this capability | allow | allow |
| `registry.read` | Read the capability list | allow | allow |
| `model:<role>` | Call a model in that role | allow | ask |
| `sensor.camera`, `sensor.screen` | Take one reading from a sensor in the interface | ask | ask |
| `network:<host>` | HTTPS requests to that host | ask | ask |
| `irreversible` (flag) | Cannot be undone | ask, every time | ask, every time |

When the user answers a question with "always", the answer is stored as a grant for that capability by
name. Grants to `*` cover built-ins only, so approving the camera for the runtime's own photo capture
never hands the camera to generated code.

## Writing a built-in capability

Add an entry to `src/core/capabilities/core.ts` (or a new file registered from `createTrance` in `src/core/host.ts`):

```ts
[
  {
    name: 'text.count_words',
    description: 'Count the words in `text`. `words` is the count.',
    input: obj({ text: { type: 'string' } }, ['text']),
    output: obj({ words: { type: 'number' } }, ['words']),
    effects: [],
    idempotent: true,
  },
  (input) => ({ words: String(input.text).split(/\s+/).filter(Boolean).length }),
],
```

Guidelines:

- **Declare every effect.** A capability that calls a model, a sensor or the network without declaring
  it is a bug, even though built-ins could technically reach those services.
- **Honour `ctx.signal`.** It aborts when the user says stop. Pass it to anything long-running.
- **Report progress** with `ctx.progress(message)` for anything that takes more than a moment; it is
  shown and, with voice on, spoken.
- **Throw clear errors.** The message is shown to the user and sent back to the planner so it can
  repair the plan.
- **Write the description for a model.** The planner sees only the name, description and schemas. Say
  what each output field means and its units.
- **Add a test** in `test/` using the scripted provider (`mockProvider`), so the suite stays offline.

## What generated capabilities may do

`capability.create` asks the `author` model for code, schemas and two to four tests. The runtime then
checks the draft, runs every test in the sandbox against a scratch copy of the screen and a scratch
store, and registers the capability only if all of them pass. Otherwise it sends the failure back and
tries again, up to three times.

Inside the sandbox the code defines `async function run(input, host)` and can reach only:

| `host.` | Present when the capability declared | Limits |
|---|---|---|
| `fetch(url, init)` | `hosts: [...]` | HTTPS on port 443 to the declared hosts only; never a private, loopback or link-local address (checked as the connection is made); GET and POST; no cookies or authorization headers; redirects not followed; 1 MB and 10 s per request; 8 requests per call |
| `store.get/set` | `store: true` | Its own rows only |
| `ui.list/get/show/setData/remove` | `ui: true` | The same validation as every surface change |
| `capabilities.list()` | `registry: true` | Read only |
| `console.log` | always | First 50 lines, 500 characters each |

There are no timers, files, environment variables, modules or other capabilities. Each call gets a fresh
engine with 64 MB of memory, a 512 KB stack and a 20 second limit.
