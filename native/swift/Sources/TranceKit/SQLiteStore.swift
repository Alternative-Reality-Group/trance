import Foundation
import SQLite3

/// The `sql` function of the native contract: synchronous SQLite with JSON in and out.
public protocol SQLStore: AnyObject {
    func query(mode: String, sql: String, paramsJSON: String) throws -> String
}

public struct SQLiteError: Error, CustomStringConvertible {
    public let description: String
}

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// SQLite through the C library that ships with iOS and macOS. Only the engine queue calls it.
public final class SQLiteStore: SQLStore {
    private var db: OpaquePointer?
    private var statements: [String: OpaquePointer] = [:]

    /// `path` is a file path, or ":memory:".
    public init(path: String = ":memory:") throws {
        if sqlite3_open(path, &db) != SQLITE_OK { throw SQLiteError(description: "could not open \(path)") }
        if path != ":memory:" { try exec("PRAGMA journal_mode = WAL") }
    }

    deinit {
        for stmt in statements.values { sqlite3_finalize(stmt) }
        sqlite3_close(db)
    }

    private var lastError: SQLiteError { SQLiteError(description: String(cString: sqlite3_errmsg(db))) }

    private func exec(_ sql: String) throws {
        var message: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &message) != SQLITE_OK {
            let text = message.map { String(cString: $0) } ?? "SQL failed"
            sqlite3_free(message)
            throw SQLiteError(description: text)
        }
    }

    public func query(mode: String, sql: String, paramsJSON: String) throws -> String {
        if mode == "exec" {
            try exec(sql)
            return ""
        }
        let stmt: OpaquePointer
        if let cached = statements[sql] {
            stmt = cached
        } else {
            var prepared: OpaquePointer?
            if sqlite3_prepare_v2(db, sql, -1, &prepared, nil) != SQLITE_OK { throw lastError }
            stmt = prepared!
            statements[sql] = stmt
        }
        sqlite3_reset(stmt)
        sqlite3_clear_bindings(stmt)
        let params = (try JSONSerialization.jsonObject(with: Data(paramsJSON.utf8), options: [.fragmentsAllowed]) as? [Any]) ?? []
        for (i, value) in params.enumerated() {
            let index = Int32(i + 1)
            switch value {
            case is NSNull: sqlite3_bind_null(stmt, index)
            case let n as NSNumber where CFGetTypeID(n) == CFBooleanGetTypeID(): sqlite3_bind_int64(stmt, index, n.boolValue ? 1 : 0)
            case let n as NSNumber where CFNumberIsFloatType(n): sqlite3_bind_double(stmt, index, n.doubleValue)
            case let n as NSNumber: sqlite3_bind_int64(stmt, index, n.int64Value)
            case let s as String: sqlite3_bind_text(stmt, index, s, -1, SQLITE_TRANSIENT)
            case let d as [String: Any]:
                let bytes = Data(base64Encoded: d["$b64"] as? String ?? "") ?? Data()
                _ = bytes.withUnsafeBytes { sqlite3_bind_blob(stmt, index, $0.baseAddress, Int32(bytes.count), SQLITE_TRANSIENT) }
            default: sqlite3_bind_text(stmt, index, "\(value)", -1, SQLITE_TRANSIENT)
            }
        }
        defer { sqlite3_reset(stmt) }

        switch mode {
        case "run":
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_DONE { break }
                if rc != SQLITE_ROW { throw lastError }
            }
            return try json(["changes": Int(sqlite3_changes(db)), "lastInsertRowid": Int(sqlite3_last_insert_rowid(db))])
        case "get", "all":
            var rows: [[String: Any]] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_DONE { break }
                if rc != SQLITE_ROW { throw lastError }
                rows.append(row(stmt))
                if mode == "get" { break }
            }
            if mode == "get" { return rows.first.map { (try? json($0)) ?? "null" } ?? "null" }
            return try json(rows)
        default:
            throw SQLiteError(description: "unknown sql mode \(mode)")
        }
    }

    private func row(_ stmt: OpaquePointer) -> [String: Any] {
        var out: [String: Any] = [:]
        for c in 0..<sqlite3_column_count(stmt) {
            let name = String(cString: sqlite3_column_name(stmt, c))
            switch sqlite3_column_type(stmt, c) {
            case SQLITE_INTEGER: out[name] = sqlite3_column_int64(stmt, c)
            case SQLITE_FLOAT: out[name] = sqlite3_column_double(stmt, c)
            case SQLITE_TEXT: out[name] = String(cString: sqlite3_column_text(stmt, c))
            case SQLITE_BLOB:
                let count = Int(sqlite3_column_bytes(stmt, c))
                let data = count > 0 ? Data(bytes: sqlite3_column_blob(stmt, c), count: count) : Data()
                out[name] = ["$b64": data.base64EncodedString()]
            default: out[name] = NSNull()
            }
        }
        return out
    }

    private func json(_ value: Any) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]), as: UTF8.self)
    }
}
