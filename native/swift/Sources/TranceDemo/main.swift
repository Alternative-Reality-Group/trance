import Foundation
import TranceKit

// A terminal app built on TranceHost: type a request, see surfaces, press buttons.
//   OPENAI_API_KEY=... swift run trance-demo      (OPENAI_BASE_URL for any compatible endpoint)
// Commands: press <surface> <component>, allow, deny, quit. Anything else is a request.
// An iOS app does the same with SurfaceView and KeychainSecrets.

let env = ProcessInfo.processInfo.environment
let dataDir = URL(fileURLWithPath: env["TRANCE_DATA"] ?? "data")
try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
let host = TranceHost(
    config: TranceConfig(platform: "swift-demo", openaiBaseURL: env["OPENAI_BASE_URL"]),
    sql: try SQLiteStore(path: dataDir.appendingPathComponent("trance.db").path),
    secrets: MemorySecrets(env["OPENAI_API_KEY"].map { ["openai": $0] } ?? [:])
)
let surfaces = SurfaceStore()
var approval: [String: Any]?
host.onMessage { message in
    surfaces.apply(message)
    let event = message["event"] as? [String: Any]
    let type = event?["type"] as? String
    let data = event?["data"] as? [String: Any] ?? [:]
    if message["type"] as? String == "hello" {
        print("Connected to Trance on \(message["platform"] ?? "?").\((message["needsKey"] as? Bool) == true ? " Set OPENAI_API_KEY first." : "")")
    } else if type == "reply" {
        print("» \(data["text"] ?? "")")
    } else if type == "approval.requested" {
        approval = event
        print("? \(data["label"] ?? data["cap"] ?? "") needs: \((data["effects"] as? [String] ?? []).joined(separator: ", "))  (allow / deny)")
    } else if type?.hasPrefix("surface.") == true {
        surfaces.surfaces.forEach { print($0.render()) }
    } else if type == "node.failed" {
        print("! \(data["error"] ?? "")")
    }
}
try host.start()
while let line = readLine()?.trimmingCharacters(in: .whitespaces) {
    let words = line.split(separator: " ").map(String.init)
    if line.isEmpty { continue }
    if line == "quit" { break }
    if words.count == 3, words[0] == "press" {
        if let action = surfaces[words[1]]?.press(words[2]) { host.send(action) } else { print("no button \(words[2]) on \(words[1])") }
    } else if (line == "allow" || line == "deny"), let a = approval {
        host.send(["type": "approval", "planId": a["planId"] ?? "", "nodeId": a["nodeId"] ?? "", "allow": line == "allow"])
        approval = nil
    } else {
        host.send(["type": "utterance", "text": line])
    }
}
host.close()
