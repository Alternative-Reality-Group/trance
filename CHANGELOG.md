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
