# Trance

**A HyperCard for the AI era.** Trance is an open-source runtime where you say what you want and an
application assembles itself in front of you, then keeps working, without a model in the loop, for as
long as you want it.

HyperCard showed in 1987 that ordinary people will build their own software when building feels like
using. Trance brings that back, with an AI doing the parts HyperTalk used to demand:

- **Building and using are the same activity.** You speak or type a request; the runtime plans it, runs
  it, and puts up an interface that stays.
- **Anything built becomes a part for building more.** When nothing existing fits a request, an agent
  writes a new capability, tests it in a sandbox and adds it to the catalog, so the next request can
  use it.
- **Once an app exists, using it needs no model.** Clicks, typing and events are handled by the
  runtime directly. Models are called only to interpret a request or to build something new.
- **Agents are never trusted.** Everything a model proposes (plans, interfaces, code) is checked by
  the runtime before it runs, and every effect beyond the runtime itself goes through a policy gate.

> **Status: early prototype (0.1).** The kernel, the interface and on-demand capabilities work and are
> tested. Applications as a unit, module contracts, a theme service and ports to other platforms are
> next. Expect the formats to change. See [Where it stands](#where-it-stands).

## Quick start

Trance runs wherever JavaScript does. The two reference platforms are a **Node server** (used from any
browser or phone on your network) and a **standalone browser build** that runs the entire runtime inside a
browser tab, with no server at all. See [Run it anywhere](#run-it-anywhere).

Requires **Node 22.13 or later** and an API key for an OpenAI-compatible model provider.

```bash
git clone https://github.com/Alternative-Reality-Group/trance.git
cd trance
npm install
npm run build
OPENAI_API_KEY=sk-... npm start
```

Open http://localhost:4747 and type a request, for example:

- "Put up a counter with a button that adds one"
- "Make a notepad called Groceries"
- "Show the capabilities you have, and keep the list up to date"
- "What is 80 plus 25 percent?" (the runtime will build a small capability for this, test it, then use it)

Press **Speak** to talk instead of typing. The browser asks for the microphone then, and for the camera
the first time a request needs a photo. You can also start without a key and enter it in the
interface; it is then kept in `data/secrets.json`, readable only by the user running Trance.

Everything Trance remembers is in `data/`. Delete that folder to start from nothing.

### In the browser, with no server

```bash
npm run build:standalone        # writes web/dist-standalone
```

Serve `web/dist-standalone` from any static host (or `npx vite preview web --mode standalone`). The runtime
runs in a Web Worker, keeps its data in the browser's origin-private file system, calls the model
provider directly from the browser, and runs generated code in QuickJS compiled to WebAssembly. If the
page is served with a Content Security Policy, it needs `'wasm-unsafe-eval'` in `script-src`, and
`connect-src` must allow the model provider and any hosts generated capabilities declare.

### From a phone

The interface works on phone screens. The runtime stays on a computer or server; the phone is a client.

1. Phone browsers only allow the microphone and camera on `https://`, so put the runtime behind HTTPS:
   a tunnel such as `cloudflared tunnel --url http://localhost:4747` or `tailscale serve 4747`, or a
   reverse proxy that terminates TLS.
2. On start, Trance prints an access link ending in `/?key=...`. Open it once on the phone; it is
   remembered after that. Without the key, every device other than the one running Trance is refused.
3. Behind a reverse proxy, set `REQUIRE_KEY=1` so that requests are never treated as local.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `OPENAI_API_KEY` | none | Key for the model provider. Can also be entered in the interface. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint, including local model servers. |
| `TRANCE_MODELS` | `config/models.json` | Which model does which job (see below). |
| `TRANCE_DB` | `data/trance.db` | Where the Node platform keeps its database. |
| `PORT` | `4747` | Port to listen on. |
| `HOST` | `127.0.0.1` | Address to listen on. `0.0.0.0` accepts connections from your network (the access key is still required). |
| `ACCESS_KEY` | random per start | The key other devices sign in with. Set it to keep it the same across restarts. |
| `REQUIRE_KEY` | off | Require the key even from this machine. Use it behind a reverse proxy or tunnel. |

Models are chosen per **role**, never by capabilities themselves. `config/models.json` maps each role
(`fast`, `planner`, `author`, `vision`, `transcribe`, `speak`) to a list of models to try in order, and
caps concurrent calls per provider. Point the roles at whatever models your provider offers; a role with
no route simply isn't available (for example, no `speak` route means no spoken replies).

## How it works

```
 you ──speak/type──► planner (model) ──plan──► scheduler ──► policy gate ──► capabilities
                                                  │                              │
                                       event log (everything)            surfaces on screen
                                                  ▲                              │
                     capability.create (model) ───┘          clicks run capabilities directly,
                     writes code + tests, run in a                     no model involved
                     QuickJS sandbox before registering
```

- **Event log.** An append-only record of everything the runtime does. The interface, audit trail,
  metrics and recovery after a restart are all read from it.
- **Capabilities.** Typed operations with JSON Schema inputs and outputs and a declared list of
  *effects* (`ui.write`, `sensor.camera`, `network:api.example.org`, `model:vision`...). Built-in ones
  ship with the runtime; generated ones are written at run time and only ever run in the sandbox.
- **Plans.** Graphs of capability calls produced by the planner. The whole plan is validated before
  anything runs; steps then start as soon as their inputs exist, so independent steps run concurrently.
- **Policy gate.** The only place that decides whether a step may run. Nothing a model says can widen a
  grant. Sensors, the network and irreversible actions ask the user; answers can be remembered per
  capability.
- **Surfaces.** Persistent interfaces described as [A2UI](https://a2ui.org) components plus a data model,
  validated by A2UI's reference implementation, stored, and patched in place.
- **Triggers.** Rerun a capability when named events happen or on a timer. This is how a surface stays
  live without a model.
- **Sandbox.** Generated code runs in QuickJS compiled to WebAssembly, one fresh engine per call, with a
  memory, stack and time limit. It sees nothing except what it declared: HTTPS to declared public hosts,
  its own key-value store, and (if declared) the surfaces and the capability list.

## Run it anywhere

The runtime is split into a **portable core** and **platforms**:

- `src/core` uses only web-standard JavaScript (`fetch`, `TextEncoder`, `crypto.getRandomValues`, timers,
  WebAssembly for the default sandbox). A test fails if it imports anything from Node, and it is
  typechecked against Web Worker types only, with no Node and no DOM.
- A **platform** gives the core a SQLite database and, optionally, a network egress, a secret store and
  a sandbox engine. That is the whole `Platform` contract in `src/core/platform.ts`.
- Interfaces talk to a runtime through one **client protocol** of JSON messages, over any transport: a
  WebSocket to a server, `postMessage` to a worker, a native bridge on a phone.

| Platform | Where | Storage | Network egress | Sandbox |
|---|---|---|---|---|
| Node (`src/platforms/node`) | Servers, desktop shells, command line | `node:sqlite` | HTTPS with private-address checks as each connection is made | QuickJS (WebAssembly) |
| Web (`src/platforms/web`) | Any modern browser, in a Web Worker | SQLite (WebAssembly) on OPFS | `fetch` | QuickJS (WebAssembly) |
| Swift (`native/swift`, prototype) | iOS and macOS apps, in JavaScriptCore | System SQLite | `URLSession` with address checks | A separate JavaScriptCore VM |
| Kotlin (`native/kotlin`, prototype) | JVM apps, in GraalJS; Android with another engine | SQLite (JDBC) | `java.net.http` with address checks | A separate GraalJS context |

Porting to another client (iOS, Android, an edge runtime, embedding in another product) means writing a
platform and, optionally, a native renderer, not porting the runtime. See [docs/porting.md](docs/porting.md).

The full design, including what is planned, is in [docs/architecture.md](docs/architecture.md). How to
write a built-in capability, and what generated ones may do, is in
[docs/capabilities.md](docs/capabilities.md).

## Develop

```bash
npm test            # unit tests: offline, with scripted models
npm run typecheck
npm run bench       # sequential versus concurrent execution of the same plans
npx tsx scripts/try.ts "first request" "second request"     # drive it from the terminal, live models
npx tsx scripts/e2e.ts <spoken-request.wav> <output-dir>     # real browser, live models (needs Playwright)
npm run build:standalone && npx tsx scripts/standalone-e2e.ts  # runtime in the browser, simulated models (needs Playwright)
```

For the interface with hot reload, run `npm start` in one terminal and `npx vite web` in another.

| Path | What it is |
|---|---|
| `src/core/kernel` | Event log, store, capability registry, policy gate, scheduler, model router, surfaces, triggers, sandbox, network policy |
| `src/core/capabilities` | Capabilities that ship with the runtime, including the one that writes new ones |
| `src/core/providers` | Model providers (one OpenAI-compatible provider today) |
| `src/core/planner.ts`, `session.ts` | Turning requests into plans; the conversation loop |
| `src/core/host.ts` | The client protocol: serves an interface over any transport |
| `src/core/platform.ts` | The `Platform` contract |
| `src/platforms/node` | Node platform and the HTTP/WebSocket server with access control |
| `src/platforms/web` | Web platform and the Web Worker entry point |
| `src/platforms/native` | Shared bridge for native apps: web APIs for bare engines, and the native contract |
| `native/` | Native hosts: Swift (`TranceKit`, root `Package.swift`) and Kotlin, and the shared bundle |
| `web` | The interface: renders surfaces, shows live plans, owns microphone and camera |
| `test` | Unit and integration tests |

## Where it stands

**Built**

- The kernel: an event log of everything, a capability registry, a policy gate, a concurrent scheduler
  with crash recovery, and model routing by role.
- The interface: A2UI surfaces that persist and update in place, with voice and camera input, usable
  from a phone.
- Catalog expansion: an agent writes new capabilities with tests, which run in a QuickJS sandbox before
  they are registered.
- Live behaviour: triggers rerun capabilities on events or timers, so an interface stays current.

**Next**

1. Cut the seams between the runtime and hosts: agent messages, an embeddable renderer, more model
   providers.
2. Native platforms for iOS and Android (the browser port is done), and native A2UI renderers.
3. Applications as the unit you save, run, share and delete.
4. A theme service, so looks change through design tokens rather than raw styles.
5. Components with full contracts (behaviour, events, data, dependencies, presentation), installable
   into more than one app.
6. Connectors and policy by boundary: sensors, network, other apps' data, secrets, money, outside
   effects.
7. A starter library large enough for convincing demos.

## Get involved

Feedback on these open questions is the most useful contribution right now; open a discussion or an
issue:

- **Agent messages.** Our own JSON format, A2A or MCP for the messages between agent roles and the
  runtime.
- **Curation.** What a component needs, and who decides, before it enters the starter set.
- **Composition and revocation.** How data flow between capabilities is checked when they are
  combined, and how a withdrawn capability reaches apps that are already installed.
- **Use cases.** What you would build first, and what the runtime would need to make that possible.

See [CONTRIBUTING.md](CONTRIBUTING.md) to send changes, and [SECURITY.md](SECURITY.md) for the threat
model and how to report a vulnerability.

## License

[Apache License 2.0](LICENSE).
