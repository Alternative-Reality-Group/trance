#if canImport(SwiftUI)
import SwiftUI

/// Draws a surface with SwiftUI. A2UI describes interfaces as data, so each
/// platform renders them natively; this covers the basic catalog's common components.
public struct SurfaceView: View {
    let surface: Surface
    let onAction: ([String: Any]) -> Void

    public init(surface: Surface, onAction: @escaping ([String: Any]) -> Void) {
        self.surface = surface
        self.onAction = onAction
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(surface.title).font(.headline)
            ComponentView(surface: surface, id: "root", scope: nil, onAction: onAction)
        }
        .padding()
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.gray.opacity(0.12)))
    }
}

struct ComponentView: View {
    let surface: Surface
    let id: String
    let scope: [String: Any]?
    let onAction: ([String: Any]) -> Void

    var body: some View {
        let c = surface.components[id] ?? [:]
        let children = surface.children(of: c, scope: scope)
        switch c["component"] as? String ?? "" {
        case "Text":
            Text(surface.text(c["text"], scope: scope)).font(font(c["variant"] as? String))
        case "Button":
            Button(children.first.map { surface.text(surface.components[$0.id]?["text"], scope: scope) } ?? "") {
                if let action = surface.press(id) { onAction(action) }
            }
            .buttonStyle(.borderedProminent)
        case "Row":
            HStack(spacing: 8) { ForEach(Array(children.enumerated()), id: \.offset) { child in
                ComponentView(surface: surface, id: child.element.id, scope: child.element.scope, onAction: onAction)
            } }
        case "Image":
            if let url = URL(string: surface.text(c["url"], scope: scope)) {
                AsyncImage(url: url) { $0.resizable().scaledToFit() } placeholder: { ProgressView() }
            }
        case "TextField":
            LabeledContent(surface.text(c["label"], scope: scope), value: surface.text(c["value"], scope: scope))
        case "Divider":
            Divider()
        default: // Column, List, Card, Tabs and anything else: stack the children
            VStack(alignment: .leading, spacing: 8) { ForEach(Array(children.enumerated()), id: \.offset) { child in
                ComponentView(surface: surface, id: child.element.id, scope: child.element.scope, onAction: onAction)
            } }
        }
    }

    private func font(_ variant: String?) -> Font {
        switch variant {
        case "h1": return .largeTitle
        case "h2": return .title
        case "h3": return .title2
        case "h4", "h5": return .headline
        case "caption": return .caption
        default: return .body
        }
    }
}
#endif
