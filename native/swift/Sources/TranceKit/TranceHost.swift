import Foundation
import JavaScriptCore
import Security

/// How the runtime is set up. `modelsJSON` defaults to the bundled config/models.json.
public struct TranceConfig {
    public var platform: String
    public var openaiBaseURL: String?
    public var modelsJSON: String?

    public init(platform: String = "ios", openaiBaseURL: String? = nil, modelsJSON: String? = nil) {
        self.platform = platform
        self.openaiBaseURL = openaiBaseURL
        self.modelsJSON = modelsJSON
    }
}

/// Where credentials live. Use `KeychainSecrets` in an app.
public protocol SecretStore: AnyObject {
    func get(_ name: String) -> String?
    func set(_ name: String, _ value: String)
}

public final class MemorySecrets: SecretStore {
    private var values: [String: String]
    private let lock = NSLock()
    public init(_ values: [String: String] = [:]) { self.values = values }
    public func get(_ name: String) -> String? { lock.lock(); defer { lock.unlock() }; return values[name] }
    public func set(_ name: String, _ value: String) { lock.lock(); values[name] = value; lock.unlock() }
}

/// Secrets in the Keychain, readable only by this app.
public final class KeychainSecrets: SecretStore {
    private let service: String
    public init(service: String = "dev.trance") { self.service = service }

    private func query(_ name: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: name]
    }

    public func get(_ name: String) -> String? {
        var q = query(name)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func set(_ name: String, _ value: String) {
        let data = Data(value.utf8)
        if SecItemUpdate(query(name) as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecItemNotFound {
            var q = query(name)
            q[kSecValueData as String] = data
            q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(q as CFDictionary, nil)
        }
    }
}

public enum TranceError: Error, CustomStringConvertible {
    case bundleMissing, javascript(String)
    public var description: String {
        switch self {
        case .bundleMissing: return "trance-native.js is missing from the package; run npm run build:native"
        case .javascript(let message): return message
        }
    }
}

/// The Trance runtime embedded in an app. It runs the shared runtime bundle
/// (native/bundle/trance-native.js, built from the TypeScript core) in
/// JavaScriptCore and implements the native contract from
/// src/platforms/native/contract.ts: SQLite, HTTP, network egress for generated
/// code, timers, randomness, secrets and an isolated sandbox context.
///
/// Everything the runtime does happens on one serial queue. Messages for the
/// interface arrive through `onMessage`; send the interface's with `send`.
public final class TranceHost {
    private let config: TranceConfig
    private let sql: SQLStore
    private let secrets: SecretStore
    private let session: URLSession
    private let egressSession: URLSession
    private let engine = DispatchQueue(label: "dev.trance.engine")
    private var context: JSContext!
    private var timers: [Int: DispatchWorkItem] = [:]
    private var cancelled = Set<Int>()
    private var localCallbacks: [Int: (String) -> Void] = [:]
    private var nextLocal = -1
    private var listeners: [([String: Any]) -> Void] = []
    private let fetchLock = NSLock()
    private var sandboxFetches: [Int: (String) -> Void] = [:]
    private var nextFetch = 1

    /// `session` carries the runtime's own requests (model providers); tests pass one with a stub protocol.
    public init(config: TranceConfig = TranceConfig(), sql: SQLStore, secrets: SecretStore, session: URLSession = .shared) {
        self.config = config
        self.sql = sql
        self.secrets = secrets
        self.session = session
        let egress = URLSessionConfiguration.ephemeral
        egress.httpCookieStorage = nil
        egress.httpShouldSetCookies = false
        egress.urlCredentialStorage = nil
        egress.timeoutIntervalForRequest = 10
        egressSession = URLSession(configuration: egress, delegate: NoRedirects(), delegateQueue: nil)
    }

    /// Receive the runtime's protocol messages (see src/core/host.ts). Called on the engine queue.
    public func onMessage(_ listener: @escaping ([String: Any]) -> Void) {
        engine.sync { listeners.append(listener) }
    }

    /// Load the runtime and start it. Returns once it has sent its first message.
    public func start() throws {
        guard let url = Bundle.module.url(forResource: "trance-native", withExtension: "js"),
              let script = try? String(contentsOf: url, encoding: .utf8) else { throw TranceError.bundleMissing }
        var startError: String?
        engine.sync {
            context = JSContext()!
            context.name = "Trance"
            context.exceptionHandler = { _, exception in
                startError = exception?.toString()
                NSLog("[trance] uncaught: %@", exception?.toString() ?? "?")
            }
            context.setObject(makeNative(), forKeyedSubscript: "__trance_native" as NSString)
            context.evaluateScript(script, withSourceURL: URL(string: "trance-native.js"))
            var start: [String: Any] = ["platform": config.platform]
            if let base = config.openaiBaseURL { start["openaiBaseUrl"] = base }
            if let models = config.modelsJSON, let object = try? JSONSerialization.jsonObject(with: Data(models.utf8)) { start["models"] = object }
            context.objectForKeyedSubscript("Trance")?.invokeMethod("start", withArguments: [json(start)])
        }
        if let startError = startError { throw TranceError.javascript(startError) }
    }

    /// Send a protocol message from the interface, e.g. `["type": "utterance", "text": "..."]`.
    public func send(_ message: [String: Any]) {
        let text = json(message)
        engine.async { self.call("__trance_receive", text) }
    }

    public func close() {
        engine.sync {
            timers.values.forEach { $0.cancel() }
            timers.removeAll()
            listeners.removeAll()
            context = nil
        }
    }

    // ---- helpers ------------------------------------------------------------------

    @discardableResult
    private func call(_ name: String, _ args: Any...) -> JSValue? {
        context?.objectForKeyedSubscript(name)?.call(withArguments: args)
    }

    /// Finish a native call with `__trance_callback` on the engine queue, unless it was cancelled.
    private func complete(_ id: Int, _ result: [String: Any]) {
        let text = json(result)
        engine.async {
            if let local = self.localCallbacks.removeValue(forKey: id) { local(text) }
            else if self.cancelled.remove(id) == nil { self.call("__trance_callback", id, text) }
        }
    }

    private func failure(_ message: String) -> [String: Any] { ["error": message] }

    // ---- the native contract ------------------------------------------------------

    /// The `__trance_native` object. Each property is one function of the contract.
    private func makeNative() -> JSValue {
        let native = JSValue(newObjectIn: context)!
        func define(_ name: String, _ block: Any) { native.setObject(block, forKeyedSubscript: name as NSString) }

        define("log", { (level: String, message: String) in NSLog("[trance %@] %@", level, message) } as @convention(block) (String, String) -> Void)
        define("randomBytes", { (n: Int) -> String in
            var bytes = [UInt8](repeating: 0, count: n)
            _ = SecRandomCopyBytes(kSecRandomDefault, n, &bytes)
            return Data(bytes).base64EncodedString()
        } as @convention(block) (Int) -> String)
        define("setTimer", { [unowned self] (id: Int, ms: Int) in
            let item = DispatchWorkItem { [weak self] in
                guard let self = self, self.timers.removeValue(forKey: id) != nil else { return }
                self.call("__trance_timer", id)
            }
            self.timers[id] = item
            self.engine.asyncAfter(deadline: .now() + .milliseconds(ms), execute: item)
        } as @convention(block) (Int, Int) -> Void)
        define("clearTimer", { [unowned self] (id: Int) in self.timers.removeValue(forKey: id)?.cancel() } as @convention(block) (Int) -> Void)
        define("sql", { [unowned self] (mode: String, sql: String, params: String) -> String in
            do { return try self.sql.query(mode: mode, sql: sql, paramsJSON: params) } catch {
                // Surface the error to JavaScript as an exception, as a SQLite binding would.
                JSContext.current()?.exception = JSValue(newErrorFromMessage: "\(error)", in: JSContext.current())
                return ""
            }
        } as @convention(block) (String, String, String) -> String)
        define("http", { [unowned self] (request: String, id: Int) in self.http(request, id) } as @convention(block) (String, Int) -> Void)
        define("egress", { [unowned self] (request: String, id: Int) in
            DispatchQueue.global().async { self.egress(request, id) }
        } as @convention(block) (String, Int) -> Void)
        define("cancel", { [unowned self] (id: Int) in self.cancelled.insert(id) } as @convention(block) (Int) -> Void)
        define("secretGet", { [unowned self] (name: String) -> String? in self.secrets.get(name) } as @convention(block) (String) -> String?)
        define("secretSet", { [unowned self] (name: String, value: String) in self.secrets.set(name, value) } as @convention(block) (String, String) -> Void)
        define("sandboxRun", { [unowned self] (request: String, id: Int) in self.runSandbox(request, id) } as @convention(block) (String, Int) -> Void)
        define("sandboxFetchDone", { [unowned self] (fetchId: Int, result: String) in
            self.fetchLock.lock()
            let done = self.sandboxFetches.removeValue(forKey: fetchId)
            self.fetchLock.unlock()
            done?(result)
        } as @convention(block) (Int, String) -> Void)
        define("send", { [unowned self] (message: String) in
            guard let object = try? JSONSerialization.jsonObject(with: Data(message.utf8)) as? [String: Any] else { return }
            self.listeners.forEach { $0(object) }
        } as @convention(block) (String) -> Void)
        return native
    }

    // ---- HTTP for the runtime itself ------------------------------------------------

    private func http(_ requestJSON: String, _ id: Int) {
        guard let r = parse(requestJSON), let url = URL(string: r["url"] as? String ?? "") else {
            return complete(id, failure("not a valid request"))
        }
        var request = URLRequest(url: url, timeoutInterval: 300)
        request.httpMethod = r["method"] as? String ?? "GET"
        (r["headers"] as? [String: String])?.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        if let body = r["bodyB64"] as? String { request.httpBody = Data(base64Encoded: body) }
        session.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            if let error { return self.complete(id, self.failure(error.localizedDescription)) }
            let res = response as? HTTPURLResponse
            var headers: [String: String] = [:]
            res?.allHeaderFields.forEach { headers["\($0.key)".lowercased()] = "\($0.value)" }
            self.complete(id, ["status": res?.statusCode ?? 0, "headers": headers, "bodyB64": (data ?? Data()).base64EncodedString()])
        }.resume()
    }

    // ---- egress for generated code ----------------------------------------------------

    /// The runtime has already checked the request; check it again here with
    /// Foundation's own URL parser, then refuse private addresses.
    ///
    /// Prototype limit: the addresses are checked before URLSession connects, and
    /// it resolves the name again, so DNS rebinding is narrowed, not closed. A
    /// Network.framework connection to the checked address closes it.
    private func egress(_ requestJSON: String, _ id: Int) {
        guard let r = parse(requestJSON), let text = r["url"] as? String, let parts = URLComponents(string: text), let url = parts.url,
              parts.scheme == "https", parts.host?.lowercased() == (r["host"] as? String), parts.port == nil || parts.port == 443,
              parts.user == nil, parts.password == nil, let host = parts.host else {
            return complete(id, failure("the address does not match the checked host"))
        }
        let addresses = TranceHost.resolve(host)
        if addresses.isEmpty || addresses.contains(where: TranceHost.isPrivate) {
            return complete(id, failure("\(host) is not a public address"))
        }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = r["method"] as? String ?? "GET"
        (r["headers"] as? [String: String])?.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        if let body = r["body"] as? String { request.httpBody = Data(body.utf8) }
        let max = r["maxBytes"] as? Int ?? 1_048_576
        egressSession.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            if let error { return self.complete(id, self.failure(error.localizedDescription)) }
            guard let data, data.count <= max else { return self.complete(id, self.failure("the response was larger than 1 MB")) }
            let res = response as? HTTPURLResponse
            var result: [String: Any] = ["status": res?.statusCode ?? 0, "text": String(decoding: data, as: UTF8.self)]
            if let location = res?.value(forHTTPHeaderField: "Location") { result["location"] = location }
            self.complete(id, result)
        }.resume()
    }

    /// The IP addresses a host name resolves to, as raw bytes (4 or 16).
    static func resolve(_ host: String) -> [[UInt8]] {
        var hints = addrinfo(ai_flags: 0, ai_family: AF_UNSPEC, ai_socktype: SOCK_STREAM, ai_protocol: 0, ai_addrlen: 0, ai_canonname: nil, ai_addr: nil, ai_next: nil)
        var list: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, "443", &hints, &list) == 0, let first = list else { return [] }
        defer { freeaddrinfo(list) }
        var out: [[UInt8]] = []
        for info in sequence(first: first, next: { $0.pointee.ai_next }) {
            guard let addr = info.pointee.ai_addr else { continue }
            if info.pointee.ai_family == AF_INET {
                var a = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                out.append(withUnsafeBytes(of: &a) { Array($0) })
            } else if info.pointee.ai_family == AF_INET6 {
                var a = addr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
                out.append(withUnsafeBytes(of: &a) { Array($0) })
            }
        }
        return out
    }

    /// Addresses that are not on the public internet. Mirrors isPrivateAddress in src/core/kernel/net.ts.
    public static func isPrivate(_ b: [UInt8]) -> Bool {
        if b.count == 4 {
            let (a, x, c) = (Int(b[0]), Int(b[1]), Int(b[2]))
            return a == 0 || a == 10 || a == 127 || (a == 100 && (64...127).contains(x)) || (a == 169 && x == 254) ||
                (a == 172 && (16...31).contains(x)) || (a == 192 && x == 168) || (a == 192 && x == 0 && (c == 0 || c == 2)) ||
                (a == 198 && (x == 18 || x == 19)) || (a == 198 && x == 51 && c == 100) || (a == 203 && x == 0 && c == 113) || a >= 224
        }
        guard b.count == 16 else { return true }
        if b[0..<10].allSatisfy({ $0 == 0 }) && b[10] == 0xff && b[11] == 0xff { return isPrivate(Array(b[12..<16])) }
        if b[0..<15].allSatisfy({ $0 == 0 }) && (b[15] == 0 || b[15] == 1) { return true } // :: and ::1
        let first = (Int(b[0]) << 8) | Int(b[1])
        return (b[0] & 0xfe) == 0xfc || // unique local fc00::/7
            (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) || // link-local fe80::/10
            b[0] == 0xff || // multicast
            (first == 0x0064 && b[2] == 0xff && b[3] == 0x9b) || // NAT64 64:ff9b::/96
            first == 0x2002 || (first == 0x2001 && b[2] == 0x0d && b[3] == 0xb8) // 6to4, documentation
    }

    // ---- sandbox -----------------------------------------------------------------------

    /// Run a sandbox request directly, for tests of the sandbox itself.
    func testSandbox(_ requestJSON: String, _ onResult: @escaping (String) -> Void) {
        engine.sync {
            let id = nextLocal
            nextLocal -= 1
            localCallbacks[id] = onResult
            runSandbox(requestJSON, id)
        }
    }

    /// Generated code runs in its own JavaScriptCore virtual machine, on its own
    /// queue, with nothing in it but the globals the contract lists. Calls back
    /// into the runtime hop to the engine queue.
    ///
    /// Prototype limit: JavaScriptCore's public API has no way to interrupt a
    /// running script or cap its memory, so a call that runs past its time limit
    /// is abandoned (the runtime moves on) but its thread keeps running. For
    /// production, run generated code in QuickJS compiled into the app.
    private func runSandbox(_ requestJSON: String, _ id: Int) {
        guard let req = parse(requestJSON), let token = req["token"] as? Int, let source = req["source"] as? String else {
            return complete(id, failure("not a valid sandbox request"))
        }
        let queue = DispatchQueue(label: "dev.trance.sandbox")
        let lock = NSLock()
        var finished = false
        var logs: [String] = []
        let finish = { [weak self] (result: [String: Any]) in
            lock.lock()
            let first = !finished
            finished = true
            lock.unlock()
            if first { self?.complete(id, result) }
        }
        let timeout = (req["timeoutMs"] as? Int) ?? 15_000
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(timeout)) { finish(["error": "ran too long and was stopped"]) }

        queue.async { [weak self] in
            guard let self = self, let vm = JSVirtualMachine(), let ctx = JSContext(virtualMachine: vm) else { return finish(["error": "no sandbox engine"]) }
            ctx.setObject(req["inputJson"] as? String ?? "null", forKeyedSubscript: "__inputJson" as NSString)
            ctx.setObject(req["outputJson"] as? String ?? "null", forKeyedSubscript: "__outputJson" as NSString)
            let callNames = req["callNames"] as? String ?? "[]"
            ctx.setObject(callNames, forKeyedSubscript: "__callNames" as NSString)
            ctx.setObject({ (line: JSValue) in
                lock.lock()
                if logs.count < 50 { logs.append(String((line.toString() ?? "").prefix(500))) }
                lock.unlock()
            } as @convention(block) (JSValue) -> Void, forKeyedSubscript: "__log" as NSString)
            let onEngine = { (op: String, a: String, b: String) -> String in
                self.engine.sync { self.call("__trance_sandbox_call", token, op, a, b)?.toString() ?? "" }
            }
            if callNames != "[]" {
                ctx.setObject({ (name: String, args: String) -> String in onEngine("call", name, args) } as @convention(block) (String, String) -> String,
                              forKeyedSubscript: "__call" as NSString)
            }
            if req["store"] as? Bool == true {
                ctx.setObject({ (key: String) -> String in onEngine("storeGet", key, "") } as @convention(block) (String) -> String,
                              forKeyedSubscript: "__storeGet" as NSString)
                ctx.setObject({ (key: String, value: String) in _ = onEngine("storeSet", key, value) } as @convention(block) (String, String) -> Void,
                              forKeyedSubscript: "__storeSet" as NSString)
            }
            if req["fetch"] as? Bool == true {
                ctx.setObject({ (url: String, initJSON: String) -> JSValue in
                    let current = JSContext.current()!
                    return JSValue(newPromiseIn: current) { resolve, reject in
                        self.fetchLock.lock()
                        let fetchId = self.nextFetch
                        self.nextFetch += 1
                        self.sandboxFetches[fetchId] = { resultJSON in
                            queue.async {
                                let r = (try? JSONSerialization.jsonObject(with: Data(resultJSON.utf8))) as? [String: Any] ?? [:]
                                if let error = r["error"] as? String { reject?.call(withArguments: [JSValue(newErrorFromMessage: error, in: current)!]) }
                                else { resolve?.call(withArguments: [r["value"] as? String ?? "null"]) }
                            }
                        }
                        self.fetchLock.unlock()
                        self.engine.async { self.call("__trance_sandbox_fetch", token, url, initJSON, fetchId) }
                    }
                } as @convention(block) (String, String) -> JSValue, forKeyedSubscript: "__fetch" as NSString)
            }
            let resolved: @convention(block) (JSValue) -> Void = { value in
                lock.lock()
                let lines = logs
                lock.unlock()
                finish(["output": value.toString() ?? "null", "logs": lines])
            }
            let rejected: @convention(block) (JSValue) -> Void = { error in finish(["error": TranceHost.describe(error)]) }
            let promise = ctx.evaluateScript(source, withSourceURL: URL(string: "capability.js"))
            if let exception = ctx.exception { return finish(["error": TranceHost.describe(exception)]) }
            promise?.invokeMethod("then", withArguments: [JSValue(object: resolved, in: ctx)!, JSValue(object: rejected, in: ctx)!])
        }
    }

    private static func describe(_ error: JSValue) -> String {
        guard error.hasProperty("message") else { return error.toString() ?? "failed" }
        let name = error.forProperty("name")?.toString() ?? "Error"
        let message = error.forProperty("message")?.toString() ?? ""
        return name == "Error" ? message : "\(name): \(message)"
    }

    private func parse(_ text: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }

    private func json(_ value: Any) -> String {
        (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])).map { String(decoding: $0, as: UTF8.self) } ?? "null"
    }
}

/// Generated code's requests never follow redirects; the runtime sees the redirect itself.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
