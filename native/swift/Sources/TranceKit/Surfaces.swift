import Foundation

/// One surface as the interface knows it: an A2UI component tree and its data model.
public final class Surface: Identifiable {
    public let id: String
    public internal(set) var title: String
    public internal(set) var components: [String: [String: Any]] = [:]
    public internal(set) var data: [String: Any] = [:]

    init(id: String, title: String) {
        self.id = id
        self.title = title
    }

    /// A property's value: a literal, or `{"path": "/x"}` bound to the data model.
    public func resolve(_ value: Any?, scope: [String: Any]? = nil) -> Any? {
        guard let binding = value as? [String: Any], binding.count == 1, let path = binding["path"] as? String else { return value }
        var current: Any? = path.hasPrefix("/") ? data : (scope ?? data)
        for key in path.split(separator: "/") {
            if let object = current as? [String: Any] { current = object[String(key)] }
            else if let array = current as? [Any], let i = Int(key), array.indices.contains(i) { current = array[i] }
            else { return nil }
        }
        return current
    }

    public func text(_ value: Any?, scope: [String: Any]? = nil) -> String {
        switch resolve(value, scope: scope) {
        case nil, is NSNull: return ""
        case let n as NSNumber: return n.stringValue
        case let s as String: return s
        case let other?: return "\(other)"
        }
    }

    /// The action a Button carries, as the protocol's `action` message.
    public func press(_ componentId: String) -> [String: Any]? {
        guard let action = components[componentId]?["action"] as? [String: Any], let event = action["event"] as? [String: Any],
              let name = event["name"] as? String else { return nil }
        var context: [String: Any] = [:]
        for (k, v) in event["context"] as? [String: Any] ?? [:] { context[k] = resolve(v) ?? NSNull() }
        return ["type": "action", "name": name, "context": context]
    }

    /// The surface as indented text, for terminals and tests.
    public func render() -> String {
        var out = "┌ \(title)\n"
        renderNode("root", depth: 1, scope: nil, into: &out)
        return out
    }

    private func renderNode(_ id: String, depth: Int, scope: [String: Any]?, into out: inout String) {
        guard let c = components[id] else { return }
        let pad = "│ " + String(repeating: "  ", count: depth - 1)
        switch c["component"] as? String ?? "" {
        case "Text": out += pad + text(c["text"], scope: scope) + "\n"
        case "Button":
            let label = (c["child"] as? String).flatMap { components[$0] }.map { text($0["text"], scope: scope) } ?? ""
            out += "\(pad)[ \(label) ]  (press \(self.id) \(id))\n"
        case "TextField", "Slider", "DateTimeInput": out += "\(pad)\(text(c["label"], scope: scope)): \(text(c["value"], scope: scope))\n"
        case "Image": out += "\(pad)[image: \(text(c["description"], scope: scope))]\n"
        default:
            for child in children(of: c, scope: scope) { renderNode(child.id, depth: depth + 1, scope: child.scope, into: &out) }
        }
    }

    /// The components a container shows, each with the data scope it renders in.
    public func children(of c: [String: Any], scope: [String: Any]?) -> [(id: String, scope: [String: Any]?)] {
        var out: [(String, [String: Any]?)] = []
        if let ids = c["children"] as? [String] { out += ids.map { ($0, scope) } }
        if let template = c["children"] as? [String: Any], let componentId = template["componentId"] as? String,
           let items = resolve(["path": template["path"] as? String ?? ""], scope: scope) as? [Any] {
            out += items.map { (componentId, $0 as? [String: Any]) }
        }
        if let child = c["child"] as? String { out.append((child, scope)) }
        if let tabs = c["tabs"] as? [[String: Any]] { out += tabs.compactMap { ($0["child"] as? String).map { ($0, scope) } } }
        return out
    }
}

/// The interface's view of the runtime: surfaces kept up to date from protocol
/// messages. It holds no state the runtime does not also hold.
public final class SurfaceStore: ObservableObject {
    @Published public private(set) var surfaces: [Surface] = []
    public init() {}

    public subscript(id: String) -> Surface? { surfaces.first { $0.id == id } }

    /// Feed every message from `TranceHost.onMessage` here (on the main thread when SwiftUI observes it).
    public func apply(_ message: [String: Any]) {
        switch message["type"] as? String {
        case "hello":
            surfaces = []
            for s in message["surfaces"] as? [[String: Any]] ?? [] {
                applyA2UI(s["messages"] as? [[String: Any]] ?? [], title: s["title"] as? String ?? "")
            }
        case "event":
            guard let event = message["event"] as? [String: Any], (event["type"] as? String)?.hasPrefix("surface.") == true,
                  let data = event["data"] as? [String: Any], let messages = data["messages"] as? [[String: Any]] else { return }
            applyA2UI(messages, title: data["title"] as? String ?? "")
        default: return
        }
        objectWillChange.send()
    }

    private func applyA2UI(_ messages: [[String: Any]], title: String) {
        for m in messages {
            if let create = m["createSurface"] as? [String: Any], let id = create["surfaceId"] as? String {
                surfaces.removeAll { $0.id == id }
                surfaces.append(Surface(id: id, title: title.isEmpty ? id : title))
            }
            if let delete = m["deleteSurface"] as? [String: Any], let id = delete["surfaceId"] as? String {
                surfaces.removeAll { $0.id == id }
            }
            if let update = m["updateComponents"] as? [String: Any], let s = self[update["surfaceId"] as? String ?? ""] {
                if !title.isEmpty { s.title = title }
                for c in update["components"] as? [[String: Any]] ?? [] { if let id = c["id"] as? String { s.components[id] = c } }
            }
            if let update = m["updateDataModel"] as? [String: Any], let s = self[update["surfaceId"] as? String ?? ""] {
                let keys = (update["path"] as? String ?? "/").split(separator: "/").map(String.init)
                if keys.isEmpty { s.data = update["value"] as? [String: Any] ?? [:] }
                else { s.data = Self.setting(s.data, keys[...], update["value"] ?? NSNull()) }
            }
        }
    }

    private static func setting(_ object: [String: Any], _ keys: ArraySlice<String>, _ value: Any) -> [String: Any] {
        var copy = object
        guard let key = keys.first else { return copy }
        copy[key] = keys.count == 1 ? value : setting(object[key] as? [String: Any] ?? [:], keys.dropFirst(), value)
        return copy
    }
}
