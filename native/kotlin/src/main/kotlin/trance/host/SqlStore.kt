package trance.host

import org.json.JSONArray
import org.json.JSONObject
import java.sql.Connection
import java.sql.DriverManager
import java.sql.PreparedStatement
import java.util.Base64

/** The `sql` function of the native contract: synchronous SQLite with JSON in and out. */
interface SqlStore {
    fun query(mode: String, sql: String, paramsJson: String): String
}

/**
 * SQLite through JDBC on the JVM. On Android, the same contract is a few lines
 * over `android.database.sqlite.SQLiteDatabase`. Only the engine thread calls it.
 */
class JdbcSqlStore(path: String) : SqlStore, AutoCloseable {
    private val connection: Connection = DriverManager.getConnection("jdbc:sqlite:$path")
    private val statements = HashMap<String, PreparedStatement>()

    override fun query(mode: String, sql: String, paramsJson: String): String {
        if (mode == "exec") {
            connection.createStatement().use { it.executeUpdate(sql) }
            return ""
        }
        val stmt = statements.getOrPut(sql) { connection.prepareStatement(sql) }
        stmt.clearParameters()
        val params = JSONArray(paramsJson)
        for (i in 0 until params.length()) {
            when (val v = params.get(i)) {
                JSONObject.NULL -> stmt.setObject(i + 1, null)
                is JSONObject -> stmt.setBytes(i + 1, Base64.getDecoder().decode(v.getString("\$b64")))
                is Int, is Long -> stmt.setLong(i + 1, (v as Number).toLong())
                is Number -> stmt.setDouble(i + 1, v.toDouble())
                is Boolean -> stmt.setLong(i + 1, if (v) 1 else 0)
                else -> stmt.setString(i + 1, v.toString())
            }
        }
        return when (mode) {
            "run" -> {
                val hasRows = stmt.execute()
                if (hasRows) stmt.resultSet.close()
                val changes = if (hasRows) 0 else stmt.updateCount
                val rowid = connection.createStatement().use { s -> s.executeQuery("SELECT last_insert_rowid()").use { it.next(); it.getLong(1) } }
                JSONObject().put("changes", changes).put("lastInsertRowid", rowid).toString()
            }
            "get", "all" -> stmt.executeQuery().use { rs ->
                val meta = rs.metaData
                val rows = JSONArray()
                while (rs.next()) {
                    val row = JSONObject()
                    for (c in 1..meta.columnCount) {
                        row.put(meta.getColumnLabel(c), when (val v = rs.getObject(c)) {
                            null -> JSONObject.NULL
                            is ByteArray -> JSONObject().put("\$b64", Base64.getEncoder().encodeToString(v))
                            else -> v
                        })
                    }
                    rows.put(row)
                    if (mode == "get") break
                }
                if (mode == "get") (if (rows.isEmpty) "null" else rows.getJSONObject(0).toString()) else rows.toString()
            }
            else -> throw IllegalArgumentException("unknown sql mode $mode")
        }
    }

    override fun close() {
        statements.values.forEach { runCatching { it.close() } }
        connection.close()
    }
}
