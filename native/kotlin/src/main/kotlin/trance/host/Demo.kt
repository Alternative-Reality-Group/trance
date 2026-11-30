package trance.host

import org.json.JSONObject
import java.io.File

/**
 * A terminal app built on [TranceHost]: type a request, see surfaces, press buttons.
 *   OPENAI_API_KEY=... gradle run        (OPENAI_BASE_URL for any compatible endpoint)
 * Commands: press <surface> <component>, allow, deny, quit. Anything else is a request.
 */
fun main() {
    val dataDir = File(System.getenv("TRANCE_DATA") ?: "data").apply { mkdirs() }
    val secrets = MemorySecrets(listOfNotNull(System.getenv("OPENAI_API_KEY")?.let { "openai" to it }).toMap())
    val host = TranceHost(
        TranceConfig(platform = "kotlin-demo", openaiBaseUrl = System.getenv("OPENAI_BASE_URL")),
        JdbcSqlStore(File(dataDir, "trance.db").path),
        secrets,
    )
    val surfaces = Surfaces()
    var approval: JSONObject? = null
    host.onMessage { msg ->
        surfaces.apply(msg)
        val e = msg.optJSONObject("event")
        when {
            msg.optString("type") == "hello" -> println("Connected to Trance on ${msg.getString("platform")}.${if (msg.getBoolean("needsKey")) " Set OPENAI_API_KEY first." else ""}")
            e?.getString("type") == "reply" -> println("» ${e.getJSONObject("data").getString("text")}")
            e?.getString("type") == "approval.requested" -> {
                approval = e
                println("? ${e.getJSONObject("data").optString("label", e.getJSONObject("data").getString("cap"))} needs: ${e.getJSONObject("data").getJSONArray("effects").join(", ")}  (allow / deny)")
            }
            e?.getString("type")?.startsWith("surface.") == true -> surfaces.all.values.forEach { println(it.render()) }
            e?.getString("type") == "node.failed" -> println("! ${e.getJSONObject("data").getString("error")}")
        }
    }
    host.start()
    while (true) {
        val line = readlnOrNull()?.trim() ?: break
        val words = line.split(Regex("\\s+"))
        when {
            line.isEmpty() -> continue
            line == "quit" -> break
            words[0] == "press" && words.size == 3 -> surfaces.all[words[1]]?.press(words[2])?.let(host::send) ?: println("no button ${words[2]} on ${words[1]}")
            (line == "allow" || line == "deny") && approval != null -> {
                host.send(JSONObject().put("type", "approval").put("planId", approval!!.getString("planId")).put("nodeId", approval!!.getString("nodeId")).put("allow", line == "allow"))
                approval = null
            }
            else -> host.send(JSONObject().put("type", "utterance").put("text", line))
        }
    }
    host.close()
}
