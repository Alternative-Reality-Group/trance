package trance.host

import org.json.JSONArray
import org.json.JSONObject

/** One surface as the interface knows it: an A2UI component tree and its data model. */
class Surface(val id: String, var title: String) {
    val components = LinkedHashMap<String, JSONObject>()
    var data = JSONObject()

    /** A property's value: a literal, or `{"path": "/x"}` bound to the data model. */
    fun resolve(value: Any?, scope: JSONObject = data): Any? {
        if (value is JSONObject && value.length() == 1 && value.has("path")) {
            val path = value.getString("path")
            var cur: Any? = if (path.startsWith("/")) data else scope
            for (key in path.split('/').filter { it.isNotEmpty() }) {
                cur = when (cur) {
                    is JSONObject -> cur.opt(key)
                    is JSONArray -> key.toIntOrNull()?.let { cur.opt(it) }
                    else -> null
                }
            }
            return cur
        }
        return value
    }

    /** The surface as indented text: enough to see it working from a terminal. */
    fun render(): String = buildString {
        appendLine("┌ $title")
        renderNode("root", 1, data, this)
    }

    private fun renderNode(id: String, depth: Int, scope: JSONObject, out: StringBuilder) {
        val c = components[id] ?: return
        val pad = "│ " + "  ".repeat(depth - 1)
        fun text(key: String) = resolve(c.opt(key), scope)?.toString() ?: ""
        when (c.optString("component")) {
            "Text" -> out.appendLine("$pad${text("text")}")
            "Button" -> {
                val label = components[c.optString("child")]?.let { resolve(it.opt("text"), scope)?.toString() } ?: c.optString("child")
                out.appendLine("$pad[ $label ]  (press ${this.id} $id)")
            }
            "TextField", "Slider", "DateTimeInput" -> out.appendLine("$pad${text("label")}: ${text("value")}")
            "CheckBox" -> out.appendLine("$pad[${if (resolve(c.opt("value"), scope) == true) "x" else " "}] ${text("label")}")
            "Image" -> out.appendLine("$pad[image: ${text("description")}]")
            "Divider" -> out.appendLine("$pad────")
            else -> {
                when (val children = c.opt("children")) {
                    is JSONArray -> for (i in 0 until children.length()) renderNode(children.getString(i), depth + 1, scope, out)
                    is JSONObject -> { // a template repeated for each item of an array
                        val items = resolve(JSONObject().put("path", children.getString("path")), scope) as? JSONArray
                        for (i in 0 until (items?.length() ?: 0)) renderNode(children.getString("componentId"), depth + 1, items!!.optJSONObject(i) ?: JSONObject(), out)
                    }
                }
                c.optString("child").takeIf { it.isNotEmpty() }?.let { renderNode(it, depth + 1, scope, out) }
                c.optJSONArray("tabs")?.let { tabs -> for (i in 0 until tabs.length()) renderNode(tabs.getJSONObject(i).getString("child"), depth + 1, scope, out) }
            }
        }
    }

    /** The action a Button carries, as the protocol's `action` message. */
    fun press(componentId: String): JSONObject? {
        val event = components[componentId]?.optJSONObject("action")?.optJSONObject("event") ?: return null
        val context = JSONObject()
        event.optJSONObject("context")?.let { ctx -> ctx.keys().forEach { k -> context.put(k, resolve(ctx.get(k)) ?: JSONObject.NULL) } }
        return JSONObject().put("type", "action").put("name", event.getString("name")).put("context", context)
    }
}

/**
 * The interface's view of the runtime: surfaces kept up to date from protocol
 * messages. A native renderer (Jetpack Compose, SwiftUI) draws from this; it
 * holds no state the runtime does not also hold.
 */
class Surfaces {
    val all = LinkedHashMap<String, Surface>()

    /** Feed every message from [TranceHost.onMessage] here. */
    fun apply(message: JSONObject) {
        when (message.optString("type")) {
            "hello" -> {
                all.clear()
                val list = message.getJSONArray("surfaces")
                for (i in 0 until list.length()) {
                    val s = list.getJSONObject(i)
                    applyA2ui(s.getJSONArray("messages"), s.getString("title"))
                }
            }
            "event" -> {
                val e = message.getJSONObject("event")
                if (!e.getString("type").startsWith("surface.")) return
                val data = e.getJSONObject("data")
                data.optJSONArray("messages")?.let { applyA2ui(it, data.optString("title", "")) }
            }
        }
    }

    private fun applyA2ui(messages: JSONArray, title: String) {
        for (i in 0 until messages.length()) {
            val m = messages.getJSONObject(i)
            m.optJSONObject("createSurface")?.let { val id = it.getString("surfaceId"); all[id] = Surface(id, title.ifEmpty { id }) }
            m.optJSONObject("deleteSurface")?.let { all.remove(it.getString("surfaceId")) }
            m.optJSONObject("updateComponents")?.let { u ->
                val s = all[u.getString("surfaceId")] ?: return@let
                if (title.isNotEmpty()) s.title = title
                val list = u.getJSONArray("components")
                for (k in 0 until list.length()) list.getJSONObject(k).let { c -> s.components[c.getString("id")] = c }
            }
            m.optJSONObject("updateDataModel")?.let { u ->
                val s = all[u.getString("surfaceId")] ?: return@let
                val keys = u.optString("path", "/").split('/').filter { it.isNotEmpty() }
                if (keys.isEmpty()) s.data = u.optJSONObject("value") ?: JSONObject()
                else {
                    var cur = s.data
                    for (key in keys.dropLast(1)) cur = cur.optJSONObject(key) ?: JSONObject().also { cur.put(key, it) }
                    cur.put(keys.last(), u.opt("value") ?: JSONObject.NULL)
                }
            }
        }
    }
}
