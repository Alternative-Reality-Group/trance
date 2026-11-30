# Architecture

This is where Trance is heading, not only what exists. Section 8 says what is built today and section 9
the order in which the rest is planned. Everything here is open to discussion: open an issue.

## 1. Vision

An AI-native operating environment. You say what you want, and the environment builds it as an
**application**: interfaces, behaviour and data, assembled from **modules**. Applications are saved in
a **library**, run from an **app directory**, and keep working without a model in the loop. Anything
built can become a part for building the next thing, so the set of modules grows with use, in
response to what people actually ask for.

The **runtime** is the product. It runs wherever the user is (browser, phone, desktop), loads
applications from a shared **repository**, keeps the user's own data on their devices, and syncs it
to their cloud space. Later, applications can be shared between users and offered in a marketplace.

The lineage is HyperCard (building and using are the same activity, and anything built is a part for
building more), Smalltalk (a live, saveable environment), and Sandstorm (each app's data held
separately, with capability-based sharing). The names and mechanics here are our own.

## 2. Principles

1. **The runtime is the product; agents contribute to it.** The runtime owns what exists, what is
   trusted, how things communicate, how state is kept and how changes are validated. Agents propose
   applications, modules, improvements and themes; the runtime decides.
2. **Constraints come only from privacy and security.** Inside its sandbox a module may use any
   language, library or design. Consent is needed only to cross a boundary (section 5).
3. **Interaction does not need a model.** Pressing a button, typing, sorting, events flowing between
   modules: all handled by the runtime. Models are called to interpret, decide or build.
4. **Definitions are shared; user data is private.** The two are stored, synced and shared by
   entirely different rules (section 3).
5. **Reuse is the economical default, not a rule.** Composing existing modules is faster and already
   tested. Writing new code is allowed whenever the model judges it better.
6. **Every change is versioned and reversible.** Safety comes from versions, regression tests and
   rollback, not from asking permission for things that cross no boundary.

## 3. Three kinds of data

| Kind | What | Where it lives | How it syncs |
|---|---|---|---|
| **Definitions** | Applications and modules: code, schemas, surfaces, event contracts, themes, tests, manifests | The repository, on the server | Immutable versions identified by content hash. Devices cache what they use. Nothing ever needs merging. |
| **User data** | What a person puts into applications: records, notes, photos, settings, facts | The user's devices, local-first | Synced to the user's cloud space. One writer (the user), so conflicts only arise between their own devices; merged with CRDTs. |
| **Shared data** | Data several users write: a family calendar, a team board | The server | Server-mediated: the server orders writes and enforces access. Devices cache it. |

Rules that follow from this split:

- Sharing or selling an application shares its **definition**, never anyone's data.
- **Every record notes the schema version that wrote it.** Each application version carries
  migrations from its predecessors; a device runs them locally when the definition it uses changes.
  Migrations are deterministic and portable (script or WebAssembly) so they run on every platform.
- **Records have random IDs** and changes are recorded as operations, so devices never collide and
  history can be merged.
- **Actions with outside effects run on one device.** A trigger that sends a message or calls a paid
  API is owned by one runtime (the server's, by default) so it never fires once per device.
- Large blobs (photos, video) sync on demand, not eagerly.

## 4. Layers

```
  ┌──────────────────────────────────────────────────────────────────────┐
  │ Repository & library    apps · modules · versions · namespaces · dir │  server
  └───────────────▲──────────────────────────────────────────────────────┘
                  │ definitions (cached)          user data (local-first, synced)
  ┌───────────────┴──────────────────────────────────────────────────────┐
  │ RUNTIME (one per device)                                             │
  │  Agent development   intent · composition · module building · design │
  │  ─────────────────────────────── proposes ────────────────────────── │
  │  Policy gate & broker   boundaries · grants · budgets · provenance   │
  │  Module runtime         contracts · versions · substrates · sandbox  │
  │  Events & execution     event log · plans · scheduler · pub/sub      │
  │  Design system          tokens · themes · scopes                     │
  │  UI protocol            A2UI surfaces · our catalog · renderer       │
  │  Store                  definitions cache · user data · sync         │
  └──────────────────────────────────────────────────────────────────────┘
```

### 4.1 Repository and library

- **Application**: a package of modules, surfaces, schemas, subscriptions and triggers, a theme, and a
  manifest of the boundaries it needs. It is the unit that is saved, run, shared and deleted.
- **Module**: a reusable part with a published contract (4.2). An application can be promoted to a
  module, and an application can use other applications' modules. This is how tools for building
  more complex applications accumulate.
- **Every save is a version.** Saves are immutable and content-addressed, so private apps get full
  history and undo with no versioning ceremony. A **release** is a named tag on one save, with its
  migrations bundled; it is needed only to publish. A new release runs alongside the old until its
  dependants have moved over.
- **Migrations accompany every schema change to an app that has data**, shared or not. For a private
  app the agent writes the migration as part of the change and it runs at once; the user never sees a
  version. Publishing adds named releases and compatibility promises for other people's data.
- **Storage: git on the server, hashes on devices.** The repository keeps one git repository per
  application and per module: forks are git forks, releases are tags, commits can be signed, and the
  module builder works in a checkout. Devices never run git. They cache snapshots by content hash,
  and run modules from built artifacts (a script bundle or a `.wasm` file) produced from a commit.
- **Forks** get their own name (`@you/calendar`, forked from `@someone/calendar`), so apps using the
  original are unaffected, and keep a link upstream to pull improvements. Code merges as git merges;
  application definitions merge structurally (components by id, fields by name), not as text.
- **Apps pin** the exact module versions they use.
- **Duplicates** across users are a later, scaling problem. Two habits now keep it solvable: every
  module carries a searchable description and schema that builders search before building, and every
  module records what it was forked or derived from.
- **Namespaces** by publisher (`@me/calendar`), so modules from different people never collide.
- **App directory**: what is installed, what is running, what each app may reach.
- Packages are **signed**, so their origin can be checked when they are shared.

### 4.2 Module runtime

Every module has a contract with four interfaces, any of which may be empty:

| Interface | Says |
|---|---|
| **Behaviour** | Operations it offers: typed inputs and outputs (JSON Schema), effects, idempotence |
| **Events** | Domain events it publishes, and the events it subscribes to |
| **Data** | Schemas it owns, and which data other modules may read or change |
| **Presentation** | Interface components it provides, for surfaces to use |

A module with no presentation is a service; one with only presentation is a component; most have
both. The capabilities built so far are modules with only the behaviour interface.

Implementations run on one of four **substrates**, chosen by the model when it builds the module,
under the same security rules:

| Substrate | For | Runs on |
|---|---|---|
| **script** (QuickJS in WebAssembly) | Logic, glue, building surfaces | Every platform |
| **wasm** (WASI) | Heavy computation in C, C++, Rust, Go | Every platform |
| **client** (browser worker or opaque iframe) | Frame-rate work: video, audio, drawing | Web; native equivalents later |
| **process** (isolated OS sandbox) | Python libraries, native tools | Server only |

A module declares which substrates it uses, so the runtime knows where it can run. It runs on the
device when it can and on the server when it must. Script and wasm are preferred for anything meant
to last, because they run everywhere.

Modules call other modules through the **broker**, with declared dependencies. Streams (video, audio,
event series) are values that can be passed between modules, and long-lived modules can run until
stopped, wired together as **pipelines**.

### 4.3 Events and execution

- **Event log**: append-only record of everything, the source of audit, recovery and the activity
  view. Per device, with the server's log authoritative for shared data and effects.
- **Plans**: graphs of module operations produced by the planner, checked before they run, executed
  by the scheduler as dependencies resolve.
- **Pub/sub**: modules publish typed domain events (`calendar.event.created`, versioned, with a
  schema); subscriptions route them to modules, triggers or agents. The runtime routes events
  deterministically; agents are involved only when a decision is needed.
- Three kinds of events, kept distinct: **UI** (a button was pressed), **domain** (a task was
  completed), **system** (a module was installed).
- **Local reactive state** stays in A2UI's data model: a binding updates without an event or a server
  round trip.
- **Triggers** run a module operation on events or on a schedule, with loop and burst protection.

No message broker or workflow engine yet: the event log and scheduler are enough for one runtime per
device. NATS and Temporal are the candidates if the server side grows beyond one process.

### 4.4 UI protocol

- Surfaces are **A2UI** messages, validated by A2UI's reference implementation, persisted, and
  patched incrementally.
- Our own **catalog**, conforming to A2UI's catalog specification: the basic catalog, plus
  - `appearance` variants on components (`primary`, `success`, `warning`, `subtle`…), never raw CSS;
  - `StreamView`: shows a live stream named by a handle in the data model;
  - `Frame`: hosts a module's presentation component in an opaque-origin iframe that cannot connect
    anywhere and talks to the page only through the broker.
- A2UI messages stay pure data. Model-written interface code runs only inside a `Frame`.
- A Button's action names a module operation, which runs directly. This is our convention on top of
  A2UI's action event and is documented as such.

### 4.5 Design system

The renderer owns how things look, as A2UI intends. A **theme service** holds semantic design tokens
(`surface`, `primary`, `text`, `border`, fonts, spacing, radius) and maps them onto the renderer's
variables (`--a2ui-color-primary`, `--a2ui-card-background` and the rest).

- **Scopes**: global, per application, per surface. "Make that list green" sets a surface-scoped
  token; "use a darker blue everywhere" changes the global theme.
- Changed by the user directly or by an agent on request, through the same service.
- Versioned, previewable and reversible.

### 4.6 Agent development

Agent roles are logical responsibilities served by models chosen per role, not separate processes:

| Role | Does |
|---|---|
| **Intent / planner** | Understands the request; composes plans and surfaces from existing modules |
| **Module builder** | Builds or improves modules: an agent loop in a build sandbox that writes files, installs packages, compiles, runs tests and reads errors until the tests pass |
| **Design** | Proposes theme changes |
| **Verifier** | Runs tests, including the previous version's tests, and checks contracts |

Two planes, kept separate:

- **Application plane**: composing surfaces, running plans, using modules.
- **Control plane**: creating or changing modules, the catalog, themes, policies.

The application plane can request control-plane changes but cannot make them silently. A change to a
module others depend on becomes a new version, verified against its predecessor's tests, with
rollback. Consent is still only asked for boundaries.

## 5. Policy and security

Everything inside a sandbox is allowed. Consent is needed only to cross one of these:

| Boundary | Examples | Default |
|---|---|---|
| **Sensors** | camera, microphone, screen, location | Ask; indicator while in use; revocable mid-stream |
| **Egress** | requests to any outside host | Ask per module and host; never private addresses |
| **User data** | another app's data, files, facts, conversation history | Ask per module and data set |
| **Secrets** | API keys, logged-in services | Never enter a sandbox; attached by the egress proxy |
| **Money** | paid APIs, model calls beyond a budget | Budget per module; ask beyond it |
| **Outside effects** | sending, buying, deleting outside the runtime | Ask every time |

- **No ambient authority**: every module starts with nothing; the broker hands it only what the
  policy gate allows.
- **Authority is transitive**: a module is approved for the union of what its dependencies can reach.
- **Data carries its origin**: approvals say what is crossing, e.g. "send a camera photo to
  api.example.org".
- **Installed apps are untrusted code**: an application arrives with its manifest, and each user
  grants their own permissions.

## 6. Clients and platforms

- **One runtime per device.** The web runtime comes first; native mobile and desktop follow, in the
  way Electron hosts a web application but with native renderers where A2UI provides them.
- The runtime core is platform-neutral. Store, network proxy and sandboxes sit behind interfaces with
  one implementation per platform.
- A runtime loads definitions from the repository and caches them, keeps user data locally, syncs it
  to the user's cloud space, and works offline with what it has.
- Thin clients remain possible: a device with a weak runtime can show surfaces from another runtime,
  as the phone does today.

## 7. Sharing, and what hosts add

With accounts: publish an application to other users, install someone else's application, share data
sets with specific people (shared data, section 3). The project defines the contracts for these and
ships one working implementation of each that runs on a single machine. Anything that has to be
*operated* (hosted agents, libraries and galleries, accounts and sync, managed connectors, payment and
review) is left to hosts, which plug in through the same contracts without forking the runtime. A host
is a service the runtime talks to, never a place the runtime has to live.

## 8. What exists today

| Built | Becomes |
|---|---|
| Event log, store, scheduler, plans, policy gate, model router by role | Kept: the events and execution layer |
| Capabilities with manifests, authoring with tests, QuickJS sandbox, persistence | Modules with only a behaviour interface; the script substrate |
| Generated capabilities with declared screen and capability-list access | Kept, under the broker |
| Triggers on system events and timers | The start of pub/sub; extended to domain events |
| A2UI surfaces, persisted and patched; buttons that run capabilities directly | Kept: the UI protocol layer |
| `style` on surfaces and components | **Replaced** by the theme service and `appearance` variants |
| Server runtime with phone and browser as thin clients | The first runtime; becomes one of several |
| One flat space of surfaces, capabilities and data | **Replaced** by applications as the unit |

## 9. Build order

Each step leaves something that works.

1. **Applications as a unit.** Package format, app scoping of surfaces, modules, data and grants;
   library and app directory; save, run, delete. Settles the format everything else depends on.
2. **Theme service and our catalog**, replacing `style`.
3. **Module contracts and pub/sub.** Four interfaces, domain events, subscriptions; versions alongside
   each other with regression tests. Milestone: one module installed into two applications.
4. **Policy by boundary** with transitive authority and data origin.
5. **Module building as an agent loop**, then the **wasm** substrate.
6. **Client substrate, streams, pipelines and `Frame`**, ending with live video filters.
7. **Repository on the server and a client runtime** that caches definitions and keeps user data
   local, synced to the cloud.
8. **A second platform** (native mobile).
9. **Accounts, sharing and shared data.**
10. **Contracts for hosted services**: libraries, payment and review, so hosts can offer them.
11. **Process substrate**, when something needs it.

## 10. Open questions

1. **Isolation for the process substrate**: a second sandbox inside the server's microVM, or a
   separate microVM per module. Deferred until needed.
2. **Code review**: should users be able to review a module's code before it is registered, or only
   in the activity record?
3. **Budgets**: per request, per day, or per module?
4. **Git hosting**: self-hosted git on the runtime's server, or a git host. Decided at step 7.
5. **Which CRDT approach** for user data sync (Automerge, cr-sqlite, or a sync service), decided at
   step 7.
6. **A2UI 1.0**: we are on the 0.9 specification. Upgrade when the catalog work starts, and check the
   reported removal of protocol-level theming.

## 11. Risks

- **Scope**: this is several research projects. The build order is arranged so stopping anywhere
  leaves something useful.
- **Plan and module quality**: everything depends on the model producing good plans and good modules.
  Validation, tests run by the runtime, and versions with rollback are the mitigation.
- **Tests written by the module's own author** remain weak evidence. Regression against earlier
  versions and independent verification help but do not solve it.
- **A2UI is pre-1.0.** The surface format stays behind one module.
- **Islands**: if most interfaces end up inside `Frame`s, A2UI has become a layout shell around a
  different model. Watch the share of surface content rendered by frames.
- **Sync** is where local-first systems fail. The definitions/user data/shared data split keeps the
  hard part small, but schema migration across devices still needs care.
