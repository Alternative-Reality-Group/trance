# Native hosts

Trance embedded in native apps. There is **one runtime**, the TypeScript core in `src/core`, and each app
runs it in the JavaScript engine its platform already has. The native code is a thin host: it supplies
storage, networking, timers, credentials and an isolated engine context for generated code, and draws
the interface natively.

```
 ┌────────────── your app ──────────────┐
 │  SwiftUI / Compose renderer          │  ← draws A2UI surfaces, sends presses and requests
 │        ▲ protocol messages (JSON)    │
 │  ┌─────┴──────────────────────────┐  │
 │  │ JavaScript engine              │  │
 │  │   bundle/trance-native.js      │  │  ← the shared runtime: built from src/core, never copied
 │  │   (core + native bridge)       │  │
 │  └─────┬──────────────────────────┘  │
 │        ▼ __trance_native (strings)   │
 │  Native host: SQLite · HTTP · egress │  ← ~400 lines per platform
 │  timers · random · Keychain · sandbox│
 └──────────────────────────────────────┘
```

| | Swift (`swift/`) | Kotlin (`kotlin/`) |
|---|---|---|
| Engine | JavaScriptCore | GraalJS on the JVM (Android: see below) |
| SQLite | The system C library | JDBC (Android: `SQLiteDatabase`) |
| HTTP | `URLSession` | `java.net.http` (Android: OkHttp) |
| Secrets | Keychain (`KeychainSecrets`) | `SecretStore` (Android: Keystore) |
| Sandbox | A separate `JSVirtualMachine` | A separate GraalJS context with a statement limit |
| Renderer | `SurfaceView` (SwiftUI) | `Surfaces` model (Compose would read it) |
| Demo | `swift run trance-demo` | `./gradlew run` (from `native/kotlin`) |

## How it fits together

- **`bundle/trance-native.js`** is the runtime for native engines: the core, plus the shared native
  bridge (`src/platforms/native`), which supplies the web APIs a bare engine lacks (`fetch`, `URL`,
  `TextEncoder`, timers, `crypto.getRandomValues`, `AbortController`) on top of a dozen native
  functions. Build it with `npm run build:native`. It is committed, so Swift Package Manager and
  Gradle need no Node; CI fails if it is out of date.
- **The native contract** (`src/platforms/native/contract.ts`) lists every function a host implements.
  Values cross as strings and numbers only.
- **The reference host** in `test/native-bridge.test.ts` implements the contract in a few dozen lines and
  runs the bundle in a bare JavaScript context. When you change the contract, change it first, then
  the Swift and Kotlin hosts.
- **Security policy stays in the shared core.** Hosts re-check network requests (scheme, host, private
  addresses) as a second line of defence, but which hosts a capability may reach, what it may call and
  how much it may fetch are decided once, in TypeScript.

## Using it

Swift: add this repository as a package dependency and use `TranceKit`:

```swift
let host = TranceHost(config: TranceConfig(platform: "ios"),
                      sql: try SQLiteStore(path: dbURL.path),
                      secrets: KeychainSecrets())
let surfaces = SurfaceStore()
host.onMessage { message in DispatchQueue.main.async { surfaces.apply(message) } }
try host.start()
host.send(["type": "utterance", "text": "Put up a counter"])
// In SwiftUI: ForEach(surfaces.surfaces) { SurfaceView(surface: $0) { host.send($0) } }
```

Kotlin:

```kotlin
val host = TranceHost(TranceConfig(platform = "android"), JdbcSqlStore(dbPath), secrets)
val surfaces = Surfaces()
host.onMessage { surfaces.apply(it) }
host.start()
host.send(JSONObject().put("type", "utterance").put("text", "Put up a counter"))
```

## Prototype limits

These are prototypes that show the shape; each limit has a known production answer.

- **Sandbox, Swift:** JavaScriptCore's public API cannot interrupt a script or cap its memory, so a call
  past its time limit is abandoned but keeps its thread. Production: QuickJS compiled into the app,
  through the same `sandboxRun` contract.
- **Sandbox, Kotlin:** GraalJS Community has statement limits and cancellation but no per-context heap
  limit. Production: an isolate (Oracle GraalVM), or QuickJS through JNI on Android.
- **DNS rebinding:** both hosts check resolved addresses before connecting, but the HTTP stack resolves
  again. Production: connect to the checked address (Network.framework on Apple platforms, OkHttp's
  `Dns` hook on Android).
- **Android** needs an engine other than GraalJS: QuickJS through JNI, Javet (V8) or Hermes. The host's
  contract code (`TranceHost.Native`) stays the same; only engine setup and value conversion change.
- **App Store review:** running model-written code is a gray area under Apple's rules on downloaded
  or generated code. Settle it before shipping; JavaScriptCore is easier to defend than an embedded
  interpreter.
- **Voice:** transcription is not bridged (the prelude has no `FormData`); use the platform's own speech
  recognition and send text.
