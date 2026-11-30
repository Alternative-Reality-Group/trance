# Porting Trance to a new client

Trance has one runtime, written in TypeScript, and many hosts. Porting it means giving the portable core
what it needs on that device, not rewriting it. The planner, scheduler, policy gate, sandbox rules and
network rules stay in one place, so every client enforces the same security model.

## The pieces

| Piece | What it is | Per client? |
|---|---|---|
| **Core** (`src/core`) | The runtime: plans, capabilities, policy, surfaces, triggers, authoring | No, shared everywhere |
| **Platform** (`Platform` in `src/core/platform.ts`) | SQLite, network egress, secrets, sandbox engine | Yes, small |
| **Transport** (`Transport` in `src/core/host.ts`) | Moves protocol messages between an interface and the runtime | Yes, tiny |
| **Renderer** | Draws A2UI surfaces and owns camera and microphone | Optional: the React interface in `web/` works in any web view |

There are two ways for a client to use Trance:

- **Embedded:** the runtime runs on the device, inside the device's JavaScript engine. It works offline
  and keeps data local. It needs a platform, a transport and a renderer.
- **Thin client:** the device talks to a runtime somewhere else (a computer at home, a server) over
  the protocol. It needs only a renderer and a protocol client, which is a small amount of JSON handling in
  any language.

## What the core expects from its JavaScript engine

The core uses only these globals, which `tsconfig.portable.json` enforces by typechecking against Web
Worker types:

`fetch`, `Response`, `ReadableStream`, `FormData`, `Blob`, `URL`, `TextEncoder`, `TextDecoder`,
`AbortController`, `crypto.getRandomValues`, `setTimeout`/`setInterval`, and `WebAssembly` for the
default sandbox only.

Browsers, workers, Node, Deno and Bun have all of them. A bare JavaScriptCore context (iOS) or Hermes
(React Native) lacks some; the host provides them, usually by bridging to native APIs.

## The Platform contract

```ts
interface Platform {
  name: string;
  sql: SqlDatabase;                     // synchronous SQLite: exec, prepare → run/get/all, close
  egress?: Egress;                      // send one already-checked request; default: fetch
  secrets?: (db) => SecretStore;        // default: a table in the database
  sandbox?: SandboxRunner;              // default: QuickJS in WebAssembly
}
```

- **`sql`** is synchronous on purpose. Every platform has a synchronous SQLite: `node:sqlite`, `bun:sqlite`,
  the WebAssembly build in a worker, the C library on iOS and Android, op-sqlite on React Native.
- **`egress`** receives a request that has already passed the runtime's checks (declared host, HTTPS,
  method, headers, size). It must not follow redirects or send cookies, and should refuse private
  addresses when the platform can tell. The Node platform checks addresses as each socket connects.
- **`sandbox`** runs untrusted generated code. A runner gets the code, the input and already-restricted
  host functions, and must provide isolation, a memory limit and a time limit. Use the default wherever
  WebAssembly is available.

The two reference platforms are `src/platforms/node` and `src/platforms/web`, each under 150 lines.

## Native apps: the shared bridge

Working prototypes for Swift (JavaScriptCore) and Kotlin (GraalJS) are in [`native/`](../native/README.md).
They share everything but a thin host:

- `src/platforms/native/prelude.ts` supplies the web APIs a bare engine lacks, on top of native functions.
- `src/platforms/native/bridge.ts` builds the `Platform`, the sandbox runner and the transport from them.
- `src/platforms/native/contract.ts` is the complete list of functions a host implements, as strings and numbers.
- `npm run build:native` bundles all of it into `native/bundle/trance-native.js`, which both hosts load.
- `test/native-bridge.test.ts` runs the bundle in a bare JavaScript context against a reference host.

## Example: an iPhone app

**Recommended: JavaScriptCore with a Swift host** (prototype: `native/swift`, package `TranceKit`). The app
loads `native/bundle/trance-native.js` into a `JSContext`. Swift provides:

| Contract | Swift |
|---|---|
| `sql` | The SQLite C library built into iOS. Synchronous calls match the contract. |
| `egress` | `URLSession`, returned to JavaScript as a promise |
| `secrets` | Keychain |
| `sandbox` | QuickJS compiled as C, or a second, empty `JSContext`. WebAssembly is generally not available in app `JSContext`s. |
| Missing globals | `fetch`, timers, `TextEncoder`/`TextDecoder`, `crypto.getRandomValues`, `URL`, `AbortController`, bridged to native code |
| Transport | A Swift function exposed to JavaScript for sending, and a JavaScript function called from Swift for receiving |
| Renderer | SwiftUI drawing A2UI surfaces, answering `sensor.request` with `AVFoundation` |

**Quickest: WKWebView with the standalone build.** Load `web/dist-standalone` in a web view and add native
code only where it helps (Keychain, camera). It feels less native, and iOS may clear web view storage.

**Check early:** App Store rules restrict apps that run code they download or generate. Running
model-written code is a gray area. Code run by Apple's own JavaScriptCore is easier to defend than an
embedded interpreter. Settle this before choosing a sandbox engine.

On-device models, such as Apple's Foundation Models, fit in as a model provider written in Swift and
exposed through the bridge.

## Android

The same shape: a JavaScript engine (Hermes, V8 through J2V8, or QuickJS through JNI), the platform's
SQLite, `OkHttp` or `HttpURLConnection` for egress, Android Keystore for secrets, and Jetpack Compose or a
`WebView` for rendering.

## Edge runtimes and embedding

Cloudflare Workers, Deno Deploy and similar have `fetch`, WebAssembly and Web Crypto, so the core runs
unchanged. Provide `sql` from the host's SQLite (a Durable Object's storage, D1 through a synchronous
wrapper, or SQLite in WebAssembly) and a transport over WebSockets. Because the core interprets JSON
Schemas instead of compiling them, it also runs where `eval` is not allowed.

To embed Trance in another product's web app, run the standalone worker and connect your own interface
to it with the protocol.

## Keeping ports honest

Every port should pass the same checks:

- `test/portability.test.ts` shows how to drive the whole runtime over a custom transport on a
  platform that supplies only a database.
- The SQL contract, the egress rules and the sandbox isolation tests in `test/` are written against the
  contracts, not against Node. A port should run them against its own implementations.
