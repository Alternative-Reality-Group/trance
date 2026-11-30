package trance.host

import org.graalvm.polyglot.Context
import org.graalvm.polyglot.Engine
import org.graalvm.polyglot.HostAccess
import org.graalvm.polyglot.PolyglotException
import org.graalvm.polyglot.ResourceLimits
import org.graalvm.polyglot.Source
import org.graalvm.polyglot.Value
import org.graalvm.polyglot.proxy.ProxyExecutable
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.security.SecureRandom
import java.time.Duration
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** How the runtime is set up. `modelsJson` defaults to the bundled config/models.json. */
data class TranceConfig(
    val platform: String = "kotlin",
    val openaiBaseUrl: String? = null,
    val modelsJson: String? = null,
)

/** Where credentials live. On Android, back this with the Keystore. */
interface SecretStore {
    fun get(name: String): String?
    fun set(name: String, value: String)
}

class MemorySecrets(initial: Map<String, String> = emptyMap()) : SecretStore {
    private val map = ConcurrentHashMap(initial)
    override fun get(name: String) = map[name]
    override fun set(name: String, value: String) { map[name] = value }
}

/**
 * The Trance runtime embedded in a Kotlin app. It runs the shared runtime
 * bundle (native/bundle/trance-native.js, built from the TypeScript core) in
 * GraalJS and implements the native contract from
 * src/platforms/native/contract.ts: SQLite, HTTP, network egress for generated
 * code, timers, randomness, secrets and an isolated sandbox context.
 *
 * Everything the runtime does happens on one engine thread. Messages for the
 * interface arrive through [onMessage]; send the interface's messages with [send].
 */
class TranceHost(
    private val config: TranceConfig = TranceConfig(),
    private val sql: SqlStore = JdbcSqlStore(":memory:"),
    private val secrets: SecretStore = MemorySecrets(),
) : AutoCloseable {
    private val engine: ExecutorService = Executors.newSingleThreadExecutor(daemon("trance-engine"))
    private val io: ExecutorService = Executors.newCachedThreadPool(daemon("trance-io"))
    private val clock = Executors.newSingleThreadScheduledExecutor(daemon("trance-timers"))
    private val http: HttpClient = HttpClient.newBuilder()
        .followRedirects(HttpClient.Redirect.NEVER)
        .connectTimeout(Duration.ofSeconds(10))
        .executor(io)
        .build()
    private val polyglot: Engine = Engine.newBuilder("js").option("engine.WarnInterpreterOnly", "false").build()
    private val random = SecureRandom()
    private val timers = ConcurrentHashMap<Int, ScheduledFuture<*>>()
    private val cancelled = ConcurrentHashMap.newKeySet<Int>()
    private val sandboxFetches = ConcurrentHashMap<Int, (String) -> Unit>()
    private val nextFetch = AtomicInteger(1)
    private val listeners = CopyOnWriteArrayList<(JSONObject) -> Unit>()
    private lateinit var context: Context

    /** Load the runtime and start it. Blocks until it has sent its first message. */
    fun start(): TranceHost {
        engine.submit {
            context = Context.newBuilder("js")
                .engine(polyglot)
                .allowHostAccess(HostAccess.EXPLICIT)
                .build()
            context.getBindings("js").putMember("__trance_native", Native())
            val bundle = javaClass.getResourceAsStream("/trance-native.js")?.use { it.readBytes().decodeToString() }
                ?: throw IllegalStateException("trance-native.js is not on the classpath; run npm run build:native")
            context.eval(Source.newBuilder("js", bundle, "trance-native.js").build())
            val startConfig = JSONObject().put("platform", config.platform)
            config.openaiBaseUrl?.let { startConfig.put("openaiBaseUrl", it) }
            config.modelsJson?.let { startConfig.put("models", JSONObject(it)) }
            context.getBindings("js").getMember("Trance").invokeMember("start", startConfig.toString())
        }.get()
        return this
    }

    /** Receive the runtime's protocol messages (see src/core/host.ts). Called on the engine thread: do not block. */
    fun onMessage(listener: (JSONObject) -> Unit) { listeners += listener }

    /** Send a protocol message from the interface, e.g. `{"type":"utterance","text":"..."}`. */
    fun send(message: JSONObject) = engine.execute { js("__trance_receive", message.toString()) }

    override fun close() {
        engine.submit { if (::context.isInitialized) context.close(true) }.get(5, TimeUnit.SECONDS)
        listOf(engine, io, clock).forEach { it.shutdownNow() }
        polyglot.close(true)
        (sql as? AutoCloseable)?.close()
    }

    // ---- helpers ------------------------------------------------------------------

    /** Call a global function in the runtime's context. Engine thread only. */
    private fun js(name: String, vararg args: Any?): Value = context.getBindings("js").getMember(name).execute(*args)

    /** Finish a native call with `__trance_callback`, on the engine thread, unless it was cancelled. */
    private fun complete(id: Int, result: JSONObject) = engine.execute {
        val local = localCallbacks.remove(id)
        if (local != null) local(result.toString())
        else if (!cancelled.remove(id)) js("__trance_callback", id, result.toString())
    }

    private val localCallbacks = ConcurrentHashMap<Int, (String) -> Unit>()
    private val nextLocal = AtomicInteger(-1)

    /** Run a sandbox request directly, for tests of the sandbox itself. */
    internal fun testSandbox(requestJson: String, onResult: (String) -> Unit) {
        val id = nextLocal.getAndDecrement()
        localCallbacks[id] = onResult
        runSandbox(JSONObject(requestJson), id)
    }

    private fun failure(message: String?) = JSONObject().put("error", message ?: "failed")

    // ---- the native contract ------------------------------------------------------

    /** The `__trance_native` object. Each method is one function of the contract. */
    inner class Native {
        @HostAccess.Export fun log(level: String, message: String) = System.err.println("[trance $level] $message")

        @HostAccess.Export fun randomBytes(n: Int): String = ByteArray(n).also(random::nextBytes).let(Base64.getEncoder()::encodeToString)

        @HostAccess.Export fun setTimer(id: Int, ms: Int) {
            timers[id] = clock.schedule({ engine.execute { if (timers.remove(id) != null) js("__trance_timer", id) } }, ms.toLong(), TimeUnit.MILLISECONDS)
        }

        @HostAccess.Export fun clearTimer(id: Int) { timers.remove(id)?.cancel(false) }

        @HostAccess.Export fun sql(mode: String, sql: String, paramsJson: String): String = this@TranceHost.sql.query(mode, sql, paramsJson)

        @HostAccess.Export fun http(requestJson: String, id: Int) {
            val r = JSONObject(requestJson)
            val body = r.optString("bodyB64", "").takeIf { it.isNotEmpty() }?.let { Base64.getDecoder().decode(it) }
            val request = HttpRequest.newBuilder(URI(r.getString("url")))
                .method(r.getString("method"), body?.let { HttpRequest.BodyPublishers.ofByteArray(it) } ?: HttpRequest.BodyPublishers.noBody())
                .timeout(Duration.ofMinutes(5))
                .withHeaders(r.optJSONObject("headers"))
                .build()
            http.sendAsync(request, HttpResponse.BodyHandlers.ofByteArray()).whenComplete { res, err ->
                complete(id, if (err != null) failure(err.message) else JSONObject()
                    .put("status", res.statusCode())
                    .put("headers", JSONObject(res.headers().map().mapValues { it.value.joinToString(", ") }))
                    .put("bodyB64", Base64.getEncoder().encodeToString(res.body())))
            }
        }

        @HostAccess.Export fun egress(requestJson: String, id: Int) {
            io.execute { complete(id, try { guardedRequest(JSONObject(requestJson)) } catch (e: Exception) { failure(e.message) }) }
        }

        @HostAccess.Export fun cancel(id: Int) { cancelled += id }

        @HostAccess.Export fun secretGet(name: String): String? = secrets.get(name)

        @HostAccess.Export fun secretSet(name: String, value: String) = secrets.set(name, value)

        @HostAccess.Export fun sandboxRun(requestJson: String, id: Int) = runSandbox(JSONObject(requestJson), id)

        @HostAccess.Export fun sandboxFetchDone(fetchId: Int, resultJson: String) { sandboxFetches.remove(fetchId)?.invoke(resultJson) }

        @HostAccess.Export fun send(messageJson: String) {
            val message = JSONObject(messageJson)
            listeners.forEach { it(message) }
        }
    }

    // ---- egress for generated code --------------------------------------------

    /**
     * The runtime has already checked the request; check it again here with
     * the JVM's own URL parser, then refuse private addresses.
     *
     * Prototype limit: the addresses are checked before java.net.http connects,
     * and it resolves the name again, so DNS rebinding is narrowed, not closed.
     * On Android, OkHttp's `Dns` hook lets the checked addresses be the ones used.
     */
    private fun guardedRequest(r: JSONObject): JSONObject {
        val uri = URI(r.getString("url"))
        val host = uri.host?.lowercase()
        if (uri.scheme != "https" || host != r.getString("host") || (uri.port != -1 && uri.port != 443) || uri.userInfo != null) {
            return failure("the address does not match the checked host")
        }
        val addresses = InetAddress.getAllByName(host)
        if (addresses.isEmpty() || addresses.any(::isPrivate)) return failure("$host is not a public address")
        val method = r.getString("method")
        val body = if (r.has("body") && !r.isNull("body")) HttpRequest.BodyPublishers.ofString(r.getString("body")) else HttpRequest.BodyPublishers.noBody()
        val request = HttpRequest.newBuilder(uri).method(method, body).timeout(Duration.ofSeconds(10)).withHeaders(r.optJSONObject("headers")).build()
        val res = http.send(request, HttpResponse.BodyHandlers.ofInputStream())
        val text = res.body().use { readLimited(it, r.getInt("maxBytes")) } ?: return failure("the response was larger than 1 MB")
        return JSONObject().put("status", res.statusCode()).put("text", text).apply {
            res.headers().firstValue("location").ifPresent { put("location", it) }
        }
    }

    private fun readLimited(input: InputStream, max: Int): String? {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) return out.toString(Charsets.UTF_8)
            if (out.size() + n > max) return null
            out.write(buffer, 0, n)
        }
    }

    private fun HttpRequest.Builder.withHeaders(headers: JSONObject?): HttpRequest.Builder = apply {
        headers?.keys()?.forEach { name ->
            // java.net.http refuses a few headers it manages itself; the runtime never needs to set them.
            runCatching { header(name, headers.getString(name)) }
        }
    }

    // ---- sandbox -------------------------------------------------------------------

    /**
     * Generated code runs in its own GraalJS context, on its own thread, with
     * nothing in it but the globals the contract lists, a statement limit and a
     * wall-clock limit. Calls back into the runtime hop to the engine thread.
     *
     * Prototype limit: GraalJS Community has no heap limit for a context; an
     * isolate (Oracle GraalVM) or QuickJS through JNI provides one.
     */
    private fun runSandbox(req: JSONObject, id: Int) {
        val thread = Executors.newSingleThreadExecutor(daemon("trance-sandbox"))
        val finished = AtomicBoolean(false)
        val logs = JSONArray()
        var box: Context? = null
        val token = req.getInt("token")
        fun finish(result: JSONObject) {
            if (!finished.compareAndSet(false, true)) return
            thread.execute { runCatching { box?.close(true) } }
            thread.shutdown()
            complete(id, result)
        }
        val timeout = clock.schedule({
            runCatching { box?.close(true) }
            finish(failure("ran too long and was stopped"))
        }, req.getLong("timeoutMs"), TimeUnit.MILLISECONDS)

        thread.execute {
            try {
                // Its own engine: GraalJS applies resource limits per engine, and nothing is shared with the runtime.
                val ctx = Context.newBuilder("js")
                    .option("engine.WarnInterpreterOnly", "false")
                    .allowHostAccess(HostAccess.NONE)
                    .resourceLimits(ResourceLimits.newBuilder().statementLimit(STATEMENT_LIMIT, null).build())
                    .build()
                box = ctx
                val g = ctx.getBindings("js")
                // Remove the engine's own extras, so the code sees only the language and the contract's globals.
                for (name in listOf("print", "printErr", "load", "loadWithNewGlobal", "quit", "exit", "Graal", "Polyglot", "Java", "console")) runCatching { g.removeMember(name) }
                g.putMember("__inputJson", req.getString("inputJson"))
                g.putMember("__outputJson", req.getString("outputJson"))
                g.putMember("__callNames", req.getString("callNames"))
                g.putMember("__log", ProxyExecutable { a ->
                    val line = a.firstOrNull()?.let { if (it.isString) it.asString() else it.toString() } ?: ""
                    if (logs.length() < 50) logs.put(line.take(500))
                    null
                })
                val onEngine = { op: String, a: String, b: String ->
                    engine.submit<String> { js("__trance_sandbox_call", token, op, a, b).asString() }.get()
                }
                if (req.getString("callNames") != "[]") {
                    g.putMember("__call", ProxyExecutable { a -> onEngine("call", a[0].asString(), a[1].asString()) })
                }
                if (req.getBoolean("store")) {
                    g.putMember("__storeGet", ProxyExecutable { a -> onEngine("storeGet", a[0].asString(), "") })
                    g.putMember("__storeSet", ProxyExecutable { a -> onEngine("storeSet", a[0].asString(), a[1].asString()); null })
                }
                if (req.getBoolean("fetch")) {
                    val deferred = ctx.eval("js", "() => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }")
                    g.putMember("__fetch", ProxyExecutable { a ->
                        val d = deferred.execute()
                        val fetchId = nextFetch.getAndIncrement()
                        sandboxFetches[fetchId] = { json ->
                            thread.execute {
                                if (!finished.get()) {
                                    val r = JSONObject(json)
                                    if (r.has("error")) d.getMember("reject").execute(ctx.eval("js", "(m) => new Error(m)").execute(r.getString("error")))
                                    else d.getMember("resolve").execute(r.getString("value"))
                                }
                            }
                        }
                        val url = a[0].asString()
                        val init = a[1].asString()
                        engine.execute { js("__trance_sandbox_fetch", token, url, init, fetchId) }
                        d.getMember("promise")
                    })
                }
                val promise = ctx.eval(Source.newBuilder("js", req.getString("source"), "capability.js").build())
                promise.invokeMember(
                    "then",
                    ProxyExecutable { a -> timeout.cancel(false); finish(JSONObject().put("output", a[0].asString()).put("logs", logs)); null },
                    ProxyExecutable { a -> timeout.cancel(false); finish(failure(describe(a[0]))); null },
                )
            } catch (e: PolyglotException) {
                timeout.cancel(false)
                finish(failure(if (e.isResourceExhausted || e.isCancelled) "ran too long and was stopped" else e.message))
            } catch (e: Exception) {
                timeout.cancel(false)
                finish(failure(e.message))
            }
        }
    }

    private fun describe(v: Value): String =
        if (v.hasMember("message")) {
            val name = v.getMember("name")?.takeIf { it.isString }?.asString()
            (if (name != null && name != "Error") "$name: " else "") + v.getMember("message").asString()
        } else v.toString()

    companion object {
        /** Roughly a few seconds of interpreted JavaScript; the wall-clock limit applies as well. */
        const val STATEMENT_LIMIT = 50_000_000L

        private fun daemon(name: String) = ThreadFactory { Thread(it, name).apply { isDaemon = true } }

        /** Addresses that are not on the public internet. Mirrors isPrivateAddress in src/core/kernel/net.ts. */
        fun isPrivate(address: InetAddress): Boolean {
            if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
                address.isSiteLocalAddress || address.isMulticastAddress) return true
            val b = address.address.map { it.toInt() and 0xff }
            if (b.size == 4) {
                val (a, x, c) = b
                return a == 0 || a == 10 || a == 127 || (a == 100 && x in 64..127) || (a == 169 && x == 254) ||
                    (a == 172 && x in 16..31) || (a == 192 && x == 168) || (a == 192 && x == 0 && (c == 0 || c == 2)) ||
                    (a == 198 && (x == 18 || x == 19)) || (a == 198 && x == 51 && c == 100) || (a == 203 && x == 0 && c == 113) || a >= 224
            }
            val first = (b[0] shl 8) or b[1]
            return (b[0] and 0xfe) == 0xfc || // unique local fc00::/7
                (first == 0x0064 && b[2] == 0xff && b[3] == 0x9b) || // NAT64 64:ff9b::/96
                first == 0x2002 || (first == 0x2001 && ((b[2] shl 8) or b[3]) == 0x0db8) || // 6to4, documentation
                (b.subList(0, 10).all { it == 0 } && b[10] == 0xff && b[11] == 0xff && isPrivate(InetAddress.getByAddress(b.subList(12, 16).map { it.toByte() }.toByteArray())))
        }
    }
}
