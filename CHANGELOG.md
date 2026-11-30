# Changelog

## 0.1.0 (unreleased)

First public release of the runtime.

- Kernel: append-only event log, SQLite store with migrations, capability registry with JSON Schema
  checks, policy gate with remembered grants, concurrent plan scheduler with crash recovery, model
  router by role with fallbacks and per-provider concurrency limits.
- Surfaces: persistent A2UI (v0.9) interfaces, validated by the reference implementation and patched in
  place; buttons that run capabilities directly with no model involved.
- Catalog expansion: `capability.create` writes a capability and its tests, runs them in a QuickJS
  sandbox and registers it only when they pass.
- Triggers: rerun a capability on events or on a timer, with burst and loop protection.
- Interface: React client with voice input and output, camera, live plan view and approvals; works on
  phones.
- One OpenAI-compatible model provider; any compatible endpoint via `OPENAI_BASE_URL`.
- Security: access key for every device other than the local machine, Origin checks on WebSocket
  connections, loopback host-name check against DNS rebinding, a strict Content Security Policy,
  connect-time private-address checks for sandboxed network access, and safe serving of stored blobs.

### Portable runtime

- The runtime is split into a portable core (`src/core`, web-standard APIs only) and platforms. A test
  and a Web-Worker-only typecheck keep the core free of Node and DOM dependencies.
- New `Platform` contract: synchronous SQLite, network egress, secrets and sandbox engine.
- New transport-neutral client protocol (`createTrance`, `Transport`), used over WebSockets and `postMessage`.
- Node platform on built-in `node:sqlite`: no native add-ons to compile.
- Web platform: the whole runtime in a browser tab, with SQLite on OPFS and no server (`npm run build:standalone`).
- Schema validation without code generation (`@cfworker/json-schema`), so it works where `eval` is forbidden.
- QuickJS loaded from its single-file build, so there is no WebAssembly file to locate on any platform.
- Blobs are stored in the database; ids, hashing and base64 use no platform APIs.
