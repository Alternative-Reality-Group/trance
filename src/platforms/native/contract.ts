/**
 * The contract between the Trance runtime and a native app that embeds it in
 * its own JavaScript engine (JavaScriptCore on iOS and macOS, GraalJS on the
 * JVM, Hermes, V8 or QuickJS on Android).
 *
 * The native side installs one global object, `__trance_native`, with the
 * functions below. Everything crosses as strings and numbers, so the contract
 * maps directly onto any engine's bridge with no custom marshalling. The rest,
 * including every web API the core needs, is shared JavaScript in this folder,
 * bundled into native/bundle/trance-native.js.
 *
 * Threading: the runtime is single-threaded. The native side must make every
 * call into JavaScript (callbacks, timers, received messages) on the one thread
 * or queue that owns the engine.
 *
 * Calls back into JavaScript, all on the engine's thread:
 *   __trance_callback(id, resultJson)   finishes an `http`, `egress` or `sandboxRun` call
 *   __trance_timer(id)                  a timer set with `setTimer` is due
 *   __trance_receive(messageJson)       a protocol message from the interface
 *   __trance_sandbox_call(token, op, a, b) → string    see `sandboxRun`
 *   __trance_sandbox_fetch(token, url, initJson, fetchId)   see `sandboxRun`
 */
export interface NativeHost {
  /** Diagnostics. `level` is log, info, warn, error or debug. */
  log(level: string, message: string): void;

  /** `n` cryptographically secure random bytes, as base64. */
  randomBytes(n: number): string;

  /** Call `__trance_timer(id)` once, after `ms` milliseconds. */
  setTimer(id: number, ms: number): void;
  clearTimer(id: number): void;

  /**
   * Run SQL against the app's SQLite database, synchronously.
   * `mode` is "exec" (run every statement in `sql`, no parameters, returns ""),
   * "run" (returns `{"changes":n,"lastInsertRowid":n}`), "get" (returns the
   * first row as an object, or `null`) or "all" (returns an array of rows).
   * Parameters and values are JSON; binary values are `{"$b64": "<base64>"}`.
   */
  sql(mode: 'exec' | 'run' | 'get' | 'all', sql: string, paramsJson: string): string;

  /**
   * An HTTP request made by the runtime itself (model providers). Request:
   * `{"url","method","headers":{},"bodyB64"?}`. Finish with
   * `__trance_callback(id, json)`: `{"status","headers":{},"bodyB64"}` or `{"error"}`.
   */
  http(requestJson: string, id: number): void;

  /**
   * An HTTP request made by generated code, already checked by the runtime.
   * Request: `{"url","host","method","headers":{},"body"?,"maxBytes"}`.
   * The native side must: re-parse `url` with its own parser and refuse it
   * unless its host equals `host` and its scheme is https; refuse private,
   * loopback and link-local addresses, ideally as the connection is made;
   * not follow redirects; send no cookies; stop beyond `maxBytes`. Finish with
   * `__trance_callback(id, json)`: `{"status","text","location"?}` or `{"error"}`.
   */
  egress(requestJson: string, id: number): void;

  /** Abandon an `http`, `egress` or `sandboxRun` call. Its callback may still arrive and is ignored. */
  cancel(id: number): void;

  /** A credential, such as `openai` for the provider key. Use the Keychain or Keystore. */
  secretGet(name: string): string | null;
  secretSet(name: string, value: string): void;

  /**
   * Run untrusted generated code in an engine context that is separate from
   * the runtime's and holds nothing but what is listed here, with a memory
   * limit if the engine has one and a time limit of `timeoutMs`.
   *
   * Request: `{"token","source","inputJson","outputJson","callNames","fetch","store","timeoutMs"}`.
   * In the new context define these globals, then evaluate `source`, which
   * evaluates to a promise of a JSON string:
   *   __inputJson, __outputJson, __callNames     the strings from the request
   *   __log(message)                             keep up to 50 lines
   *   __call(name, argsJson) → string            only if callNames is not "[]":
   *        return __trance_sandbox_call(token, "call", name, argsJson) from the runtime's context
   *   __storeGet(key) → string                   only if store: __trance_sandbox_call(token, "storeGet", key, "")
   *   __storeSet(key, valueJson)                 only if store: __trance_sandbox_call(token, "storeSet", key, valueJson)
   *   __fetch(url, initJson) → Promise<string>   only if fetch: call
   *        __trance_sandbox_fetch(token, url, initJson, fetchId) in the runtime's context; it answers with
   *        `sandboxFetchDone(fetchId, resultJson)`, where resultJson is `{"value": "<json>"}` or `{"error"}`
   * Finish with `__trance_callback(id, json)`: `{"output":"<json>","logs":[]}` or `{"error"}`.
   */
  sandboxRun(requestJson: string, id: number): void;
  sandboxFetchDone(fetchId: number, resultJson: string): void;

  /** A protocol message for the interface (see src/core/host.ts). */
  send(messageJson: string): void;
}
