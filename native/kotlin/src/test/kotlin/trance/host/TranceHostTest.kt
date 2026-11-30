package trance.host

import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The same scenario as test/native-bridge.test.ts, on the JVM: the shared
 * runtime bundle in GraalJS, served by the Kotlin host, with a local stand-in
 * for the model provider.
 */
class TranceHostTest {
    private lateinit var model: HttpServer
    private lateinit var host: TranceHost
    private val messages = CopyOnWriteArrayList<JSONObject>()
    private val surfaces = Surfaces()

    private fun reply(body: JSONObject): Any {
        val system = body.optString("instructions")
        val prompt = body.getJSONArray("input").getJSONObject(0).getJSONArray("content").getJSONObject(0).getString("text")
        return when {
            system.startsWith("You write a new capability") -> JSONObject(
                """{
                  "description": "Add up numbers and count calls. sum is the total, calls how many times it ran.",
                  "input": {"type":"object","properties":{"numbers":{"type":"array","items":{"type":"number"}}},"required":["numbers"],"additionalProperties":false},
                  "output": {"type":"object","properties":{"sum":{"type":"number"},"calls":{"type":"number"}},"required":["sum","calls"],"additionalProperties":false},
                  "hosts": [], "store": true, "ui": true, "idempotent": false,
                  "code": "async function run(input, host) { const calls = (host.store.get('calls') ?? 0) + 1; host.store.set('calls', calls); const sum = input.numbers.reduce((a, b) => a + b, 0); host.ui.show({ surfaceId: 'sum', title: 'Sum', components: [{ id: 'root', component: 'Text', text: 'Sum: ' + sum }] }); console.log('summed', input.numbers.length); return { sum, calls }; }",
                  "tests": [
                    {"name":"adds","input":{"numbers":[1,2,3]},"expect":{"sum":6}},
                    {"name":"empty","input":{"numbers":[]},"check":"output.sum === 0 && output.calls >= 1"}
                  ]
                }""",
            )
            prompt.contains("(automatic follow-up)") -> JSONObject("""{"reply":"Adding.","nodes":[{"id":"a","cap":"numbers.sum","in":{"numbers":[20,22]}}]}""")
            prompt.contains("add up") -> JSONObject("""{"reply":"Building it.","nodes":[{"id":"c","cap":"capability.create","in":{"name":"numbers.sum","purpose":"add numbers"}}]}""")
            else -> JSONObject(
                """{"reply":"A counter.","nodes":[{"id":"s","cap":"surface.show","in":{"surfaceId":"counter","title":"Counter","data":{"count":0},"components":[
                  {"id":"root","component":"Column","children":["t","b"]},
                  {"id":"t","component":"Text","text":{"path":"/count"}},
                  {"id":"bt","component":"Text","text":"Add one"},
                  {"id":"b","component":"Button","child":"bt","action":{"event":{"name":"surface.add_to_number","context":{"surfaceId":"counter","path":"/count"}}}}
                ]}}]}""",
            )
        }
    }

    @BeforeTest
    fun setUp() {
        model = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
        model.createContext("/v1/responses") { ex ->
            val body = JSONObject(ex.requestBody.readBytes().decodeToString())
            val events = listOf(
                JSONObject().put("type", "response.output_text.delta").put("delta", reply(body).toString()),
                JSONObject().put("type", "response.completed").put("response", JSONObject().put("usage", JSONObject())),
            )
            val out = events.joinToString("") { "data: $it\n\n" }.toByteArray()
            ex.responseHeaders.add("Content-Type", "text/event-stream")
            ex.sendResponseHeaders(200, out.size.toLong())
            ex.responseBody.use { it.write(out) }
        }
        model.start()
        val route = """[{"provider":"openai","model":"m"}]"""
        host = TranceHost(
            TranceConfig(
                platform = "kotlin-test",
                openaiBaseUrl = "http://127.0.0.1:${model.address.port}/v1",
                modelsJson = """{"routes":{"planner":$route,"author":$route}}""",
            ),
            secrets = MemorySecrets(mapOf("openai" to "sk-test")),
        )
        host.onMessage { messages += it; synchronized(surfaces) { surfaces.apply(it) } }
        host.start()
    }

    @AfterTest
    fun tearDown() {
        host.close()
        model.stop(0)
    }

    private fun events(type: String) = messages.mapNotNull { it.optJSONObject("event") }.filter { it.getString("type") == type }

    private fun waitFor(what: String, seconds: Long = 20, check: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        while (!check()) {
            if (System.nanoTime() > end) fail("timed out waiting for $what. Errors: ${events("error") + events("node.failed")}")
            Thread.sleep(25)
        }
    }

    @Test
    fun `runs the runtime and serves an interface`() {
        val hello = messages.first()
        assertEquals("hello", hello.getString("type"))
        assertEquals("kotlin-test", hello.getString("platform"))
        assertEquals(false, hello.getBoolean("needsKey"))

        host.send(JSONObject().put("type", "utterance").put("text", "a counter please"))
        waitFor("the counter") { synchronized(surfaces) { surfaces.all["counter"] != null } }
        assertTrue(events("reply").any { it.getJSONObject("data").getString("text") == "A counter." })

        // A press runs a capability with no model involved.
        val press = synchronized(surfaces) { surfaces.all.getValue("counter").press("b") }!!
        host.send(press)
        host.send(press)
        waitFor("two presses") { synchronized(surfaces) { surfaces.all.getValue("counter").data.optInt("count") == 2 } }
        val text = synchronized(surfaces) { surfaces.all.getValue("counter").render() }
        assertTrue(text.contains("│   2"), text)
    }

    @Test
    fun `writes a capability, tests it in the sandbox context and uses it`() {
        host.send(JSONObject().put("type", "utterance").put("text", "add up 20 and 22"))
        waitFor("the new capability to run") { events("node.done").any { it.getJSONObject("data").getString("cap") == "numbers.sum" } }
        waitFor("its surface") { synchronized(surfaces) { surfaces.all["sum"] != null } }
        val rendered = synchronized(surfaces) { surfaces.all.getValue("sum").render() }
        assertTrue(rendered.contains("Sum: 42"), rendered)
        val progress = events("node.progress").map { it.getJSONObject("data").getString("message") }
        assertTrue("summed 2" in progress, progress.toString())
        assertEquals(emptyList(), events("error"))
    }

    @Test
    fun `stops runaway generated code and keeps it away from the host`() {
        fun sandbox(source: String): JSONObject {
            val done = CountDownLatch(1)
            var result = JSONObject()
            // Drive the contract directly, as the runtime would.
            val request = JSONObject().put("token", 1).put("source", source).put("inputJson", "null").put("outputJson", "null")
                .put("callNames", "[]").put("fetch", false).put("store", false).put("timeoutMs", 1500)
            val callback = { json: String -> result = JSONObject(json); done.countDown() }
            host.testSandbox(request.toString(), callback)
            assertTrue(done.await(10, TimeUnit.SECONDS), "the sandbox did not finish")
            return result
        }
        assertEquals("ran too long and was stopped", sandbox("(async () => { while (true) {} })()").getString("error"))
        val probe = sandbox("(async () => JSON.stringify([typeof Java, typeof Polyglot, typeof print, typeof load, typeof __trance_native, typeof setTimeout]))()")
        assertEquals("""["undefined","undefined","undefined","undefined","undefined","undefined"]""", probe.getString("output"))
    }

    @Test
    fun `knows which addresses are private`() {
        for (a in listOf("10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.0.1", "100.64.1.1", "::1", "fd00::1", "fe80::1", "64:ff9b::a00:1")) {
            assertTrue(TranceHost.isPrivate(InetAddress.getByName(a)), a)
        }
        for (a in listOf("1.1.1.1", "93.184.216.34", "2606:4700:4700::1111")) {
            assertEquals(false, TranceHost.isPrivate(InetAddress.getByName(a)), a)
        }
    }
}
