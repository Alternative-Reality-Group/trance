import Foundation
import XCTest
@testable import TranceKit

/// A stand-in for the model provider, answering the Responses API at https://model.test.
final class StubModel: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "model.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                body.append(buffer, count: n)
            }
            stream.close()
        }
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
        let reply = StubModel.reply(json)
        let events: [[String: Any]] = [
            ["type": "response.output_text.delta", "delta": reply],
            ["type": "response.completed", "response": ["usage": [:]]],
        ]
        let text = events.map { "data: \(String(decoding: try! JSONSerialization.data(withJSONObject: $0), as: UTF8.self))\n\n" }.joined()
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/event-stream"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(text.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    static func reply(_ body: [String: Any]) -> String {
        let system = body["instructions"] as? String ?? ""
        let input = (body["input"] as? [[String: Any]])?.first?["content"] as? [[String: Any]]
        let prompt = input?.first?["text"] as? String ?? ""
        if system.hasPrefix("You write a new capability") {
            return """
            {"description":"Add up numbers and count calls. sum is the total, calls how many times it ran.",
             "input":{"type":"object","properties":{"numbers":{"type":"array","items":{"type":"number"}}},"required":["numbers"],"additionalProperties":false},
             "output":{"type":"object","properties":{"sum":{"type":"number"},"calls":{"type":"number"}},"required":["sum","calls"],"additionalProperties":false},
             "hosts":[],"store":true,"ui":true,"idempotent":false,
             "code":"async function run(input, host) { const calls = (host.store.get('calls') ?? 0) + 1; host.store.set('calls', calls); const sum = input.numbers.reduce((a, b) => a + b, 0); host.ui.show({ surfaceId: 'sum', title: 'Sum', components: [{ id: 'root', component: 'Text', text: 'Sum: ' + sum }] }); console.log('summed', input.numbers.length); return { sum, calls }; }",
             "tests":[{"name":"adds","input":{"numbers":[1,2,3]},"expect":{"sum":6}},{"name":"empty","input":{"numbers":[]},"check":"output.sum === 0 && output.calls >= 1"}]}
            """
        }
        if prompt.contains("(automatic follow-up)") {
            return #"{"reply":"Adding.","nodes":[{"id":"a","cap":"numbers.sum","in":{"numbers":[20,22]}}]}"#
        }
        if prompt.contains("add up") {
            return #"{"reply":"Building it.","nodes":[{"id":"c","cap":"capability.create","in":{"name":"numbers.sum","purpose":"add numbers"}}]}"#
        }
        return """
        {"reply":"A counter.","nodes":[{"id":"s","cap":"surface.show","in":{"surfaceId":"counter","title":"Counter","data":{"count":0},"components":[
          {"id":"root","component":"Column","children":["t","b"]},
          {"id":"t","component":"Text","text":{"path":"/count"}},
          {"id":"bt","component":"Text","text":"Add one"},
          {"id":"b","component":"Button","child":"bt","action":{"event":{"name":"surface.add_to_number","context":{"surfaceId":"counter","path":"/count"}}}}
        ]}}]}
        """
    }
}

/// The same scenario as test/native-bridge.test.ts and the Kotlin tests: the
/// shared runtime bundle in JavaScriptCore, served by the Swift host.
final class TranceHostTests: XCTestCase {
    var host: TranceHost!
    let surfaces = SurfaceStore()
    let lock = NSLock()
    var messages: [[String: Any]] = []

    override func setUpWithError() throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubModel.self]
        let route = #"[{"provider":"openai","model":"m"}]"#
        host = TranceHost(
            config: TranceConfig(platform: "swift-test", openaiBaseURL: "https://model.test/v1", modelsJSON: #"{"routes":{"planner":\#(route),"author":\#(route)}}"#),
            sql: try SQLiteStore(),
            secrets: MemorySecrets(["openai": "sk-test"]),
            session: URLSession(configuration: configuration)
        )
        host.onMessage { [unowned self] message in
            self.lock.lock()
            self.messages.append(message)
            self.surfaces.apply(message)
            self.lock.unlock()
        }
        try host.start()
    }

    override func tearDown() { host.close() }

    private func events(_ type: String) -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        return messages.compactMap { $0["event"] as? [String: Any] }.filter { $0["type"] as? String == type }
    }

    private func surface(_ id: String) -> Surface? {
        lock.lock()
        defer { lock.unlock() }
        return surfaces[id]
    }

    private func waitFor(_ what: String, seconds: Double = 20, _ check: () -> Bool) {
        let end = Date().addingTimeInterval(seconds)
        while !check() {
            if Date() > end { return XCTFail("timed out waiting for \(what). Errors: \(events("error") + events("node.failed"))") }
            RunLoop.current.run(until: Date().addingTimeInterval(0.025))
        }
    }

    func testRunsTheRuntimeAndServesAnInterface() throws {
        lock.lock()
        let hello = messages.first
        lock.unlock()
        XCTAssertEqual(hello?["type"] as? String, "hello")
        XCTAssertEqual(hello?["platform"] as? String, "swift-test")
        XCTAssertEqual(hello?["needsKey"] as? Bool, false)

        host.send(["type": "utterance", "text": "a counter please"])
        waitFor("the counter") { surface("counter") != nil }
        XCTAssertTrue(events("reply").contains { ($0["data"] as? [String: Any])?["text"] as? String == "A counter." })

        // A press runs a capability with no model involved.
        let press = try XCTUnwrap(surface("counter")?.press("b"))
        host.send(press)
        host.send(press)
        waitFor("two presses") { (surface("counter")?.data["count"] as? NSNumber)?.intValue == 2 }
        XCTAssertTrue(surface("counter")!.render().contains("│   2"), surface("counter")!.render())
    }

    func testWritesACapabilityTestsItInTheSandboxAndUsesIt() {
        host.send(["type": "utterance", "text": "add up 20 and 22"])
        waitFor("the new capability to run") { events("node.done").contains { ($0["data"] as? [String: Any])?["cap"] as? String == "numbers.sum" } }
        waitFor("its surface") { surface("sum") != nil }
        XCTAssertTrue(surface("sum")?.render().contains("Sum: 42") == true, surface("sum")?.render() ?? "")
        let progress = events("node.progress").compactMap { ($0["data"] as? [String: Any])?["message"] as? String }
        XCTAssertTrue(progress.contains("summed 2"), "\(progress)")
        XCTAssertEqual(events("error").count, 0, "\(events("error"))")
    }

    func testTheSandboxHoldsNothingButTheContract() throws {
        func sandbox(_ source: String, timeoutMs: Int = 3000) -> [String: Any] {
            let done = expectation(description: "sandbox")
            var result: [String: Any] = [:]
            let request: [String: Any] = ["token": 1, "source": source, "inputJson": "null", "outputJson": "null", "callNames": "[]",
                                          "fetch": false, "store": false, "timeoutMs": timeoutMs]
            host.testSandbox(String(decoding: try! JSONSerialization.data(withJSONObject: request), as: UTF8.self)) { json in
                result = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] ?? [:]
                done.fulfill()
            }
            wait(for: [done], timeout: 10)
            return result
        }
        let probe = sandbox("(async () => JSON.stringify([typeof __trance_native, typeof setTimeout, typeof fetch, typeof XMLHttpRequest, typeof require]))()")
        XCTAssertEqual(probe["output"] as? String, #"["undefined","undefined","undefined","undefined","undefined"]"#)
        // JavaScriptCore cannot interrupt a script, so the runtime abandons it at its time limit.
        XCTAssertEqual(sandbox("(async () => { while (true) {} })()", timeoutMs: 500)["error"] as? String, "ran too long and was stopped")
    }

    func testKnowsWhichAddressesArePrivate() {
        XCTAssertTrue(TranceHost.isPrivate([10, 0, 0, 1]))
        XCTAssertTrue(TranceHost.isPrivate([127, 0, 0, 1]))
        XCTAssertTrue(TranceHost.isPrivate([169, 254, 169, 254]))
        XCTAssertTrue(TranceHost.isPrivate([100, 64, 0, 1]))
        XCTAssertTrue(TranceHost.isPrivate([UInt8](repeating: 0, count: 15) + [1]))
        XCTAssertTrue(TranceHost.isPrivate([0xfd] + [UInt8](repeating: 0, count: 14) + [1]))
        XCTAssertFalse(TranceHost.isPrivate([1, 1, 1, 1]))
        XCTAssertFalse(TranceHost.isPrivate([0x26, 0x06, 0x47, 0x00] + [UInt8](repeating: 0, count: 11) + [1]))
    }
}
